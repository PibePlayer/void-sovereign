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
  HitZone,
  HullClassTag,
  HullId,
  ShipBlueprint,
  SideBattleStats,
  SubsystemId,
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
  lastHullBreachEventTime: number;
  subHp: [number, number, number, number];
  subMaxHp: [number, number, number, number];
  subDamagedEmitted: [boolean, boolean, boolean, boolean];
  subDestroyedEmitted: [boolean, boolean, boolean, boolean];
  alive: boolean;
  active: boolean;
  orbitPhase: number;
  orbitSign: number;
  strafeY: number;
  plannedWaves: PlannedDroneWave[];
  droneLaunchEventEmitted: boolean;
  totalPlannedDrones: number;
  droneShotCounter: number;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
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

/**
 * Computes a unit quaternion rotating local +Z (0, 0, 1) to align with
 * normalized forward vector (fx, fy, fz) with minimal roll.
 */
function forwardToQuaternion(fx: number, fy: number, fz: number): Quat {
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
  const ux = zy * rz - zz * ry;
  const uy = zz * rx - zx * rz;
  const uz = zx * ry - zy * rx;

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
      return { maxY: 20, maxZ: 54 };
    case 'artillery':
    case 'factory':
      return { maxY: 24, maxZ: 72 };
  }
}

function isCapitalHull(hullId: HullId): boolean {
  return hullId === 'battleship' || hullId === 'dreadnaught' || hullId === 'factory';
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
  const frame: EntityFrameState = {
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
  if (!e.meta.isDrone) {
    if (!e.alive) {
      frame.subsystems = [0, 0, 0, 0];
    } else {
      frame.subsystems = [
        Math.round(clamp((e.subHp[0] / Math.max(1, e.subMaxHp[0])) * 100, 0, 100)),
        Math.round(clamp((e.subHp[1] / Math.max(1, e.subMaxHp[1])) * 100, 0, 100)),
        Math.round(clamp((e.subHp[2] / Math.max(1, e.subMaxHp[2])) * 100, 0, 100)),
        Math.round(clamp((e.subHp[3] / Math.max(1, e.subMaxHp[3])) * 100, 0, 100)),
      ];
    }
  }
  return frame;
}

const SUBSYSTEM_IDS: readonly SubsystemId[] = ['engines', 'weapons', 'shields', 'special'];
const SUBSYSTEM_LABELS: Record<SubsystemId, string> = {
  engines: 'Engines',
  weapons: 'Weapons',
  shields: 'Shield Gen',
  special: 'Special Pod',
};

function computeLocalHitInfo(
  attacker: SimEntity,
  target: SimEntity,
  rng: Mulberry32,
): { localHitOffset: [number, number, number]; hitZone: HitZone } {
  let dx = attacker.x - target.x;
  let dy = attacker.y - target.y;
  let dz = attacker.z - target.z;
  const len = Math.hypot(dx, dy, dz);
  if (len > 1e-4) {
    dx /= len;
    dy /= len;
    dz /= len;
  } else {
    dx = 0;
    dy = 0;
    dz = 1;
  }

  // Rotate world incoming dir into ship-local space using conjugate of target quaternion (-qx, -qy, -qz, qw)
  const qx = -target.qx;
  const qy = -target.qy;
  const qz = -target.qz;
  const qw = target.qw;

  const tx = 2 * (qy * dz - qz * dy);
  const ty = 2 * (qz * dx - qx * dz);
  const tz = 2 * (qx * dy - qy * dx);

  let lx = dx + qw * tx + (qy * tz - qz * ty);
  let ly = dy + qw * ty + (qz * tx - qx * tz);
  let lz = dz + qw * tz + (qx * ty - qy * tx);

  lx += rng.range(-0.32, 0.32);
  ly += rng.range(-0.28, 0.28);
  lz += rng.range(-0.32, 0.32);

  const lLen = Math.hypot(lx, ly, lz) || 1;
  lx /= lLen;
  ly /= lLen;
  lz /= lLen;

  const ax = Math.abs(lx);
  const ay = Math.abs(ly);
  const az = Math.abs(lz);

  let hitZone: HitZone;
  if (az >= ax && az >= ay) {
    hitZone = lz >= 0 ? 'bow' : 'aft';
  } else if (ax >= ay) {
    hitZone = lx >= 0 ? 'starboard' : 'port';
  } else {
    hitZone = ly >= 0 ? 'dorsal' : 'ventral';
  }

  return {
    localHitOffset: [round2(lx), round2(ly), round2(lz)],
    hitZone,
  };
}

function chooseSubsystemForZone(hitZone: HitZone, target: SimEntity, rng: Mulberry32): number {
  const hasSpecial = target.meta.specialId !== 'none';
  const hasShield = target.meta.maxShield > 0;
  const r = rng.next();
  switch (hitZone) {
    case 'aft':
      return r < 0.72 ? 0 : r < 0.88 ? 1 : hasSpecial ? 3 : 0;
    case 'bow':
      return r < 0.62 ? 1 : r < 0.84 && hasShield ? 2 : hasSpecial ? 3 : 1;
    case 'port':
    case 'starboard':
      return r < 0.52 ? 1 : r < 0.76 ? 0 : hasShield ? 2 : 1;
    case 'dorsal':
      return r < 0.54 && hasShield ? 2 : r < 0.8 ? 1 : hasSpecial ? 3 : 2;
    case 'ventral':
      return r < 0.52 && hasSpecial ? 3 : r < 0.8 ? 0 : 1;
  }
}

function getSubsystemFactor(e: SimEntity, idx: number): number {
  if (e.meta.isDrone) return 1;
  return clamp(e.subHp[idx] / Math.max(1, e.subMaxHp[idx]), 0, 1);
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
    const count = list.length;

    for (let i = 0; i < count; i++) {
      const bp = list[i];
      const hull = HULLS[bp.hullId];
      const weapon = WEAPONS[bp.weaponId];
      const special = SPECIALS[bp.specialId];

      // Distribute across Z and Y cleanly with deterministic jitter
      const frac = count === 1 ? 0.5 : i / (count - 1);
      const baseZ = (frac * 2 - 1) * maxZ * 0.85;
      const layer = (i % 3) - 1;
      const baseY = layer * (maxY * 0.45);

      const xMag = rng.range(xMin, xMax);
      const x = sideSign * xMag;
      const y = clamp(baseY + rng.range(-maxY * 0.35, maxY * 0.35), -45, 45);
      const z = clamp(baseZ + rng.range(-10, 10), -95, 95);

      const maxHp = round2(hull.baseHp * faction.hpMultiplier * (1 + special.hpBonusPct));
      const maxShield = round2(
        hull.baseShield * faction.shieldMultiplier * (1 + special.shieldBonusPct),
      );
      const maxSpeed =
        hull.speed * faction.speedMultiplier * (1 + special.speedBonusPct) * SPEED_SCALE;
      const evasion = clamp(hull.evasion + special.evasionBonus, 0, 0.82);

      const q = forwardToQuaternion(forwardX, 0, 0);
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
        spawnTime: 0,
        deathTime: null,
        killedById: null,
        killedByName: null,
        deathReason: null,
        totalDamageDealt: 0,
        kills: 0,
      };

      const entity: SimEntity = {
        index,
        meta,
        hullClass: hull.hullClass,
        x,
        y,
        z,
        vx: forwardX * maxSpeed * 0.5,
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
        lastHullBreachEventTime: -999,
        subHp: [
          round2(maxHp * 0.26),
          round2(maxHp * 0.28),
          round2(Math.max(16, maxHp * 0.22)),
          round2(maxHp * 0.26),
        ],
        subMaxHp: [
          round2(maxHp * 0.26),
          round2(maxHp * 0.28),
          round2(Math.max(16, maxHp * 0.22)),
          round2(maxHp * 0.26),
        ],
        subDamagedEmitted: [false, false, false, false],
        subDestroyedEmitted: [false, false, false, false],
        alive: true,
        active: true,
        orbitPhase: rng.range(0, Math.PI * 2),
        orbitSign: rng.chance(0.5) ? 1 : -1,
        strafeY: rng.range(-1, 1),
        plannedWaves: [],
        droneLaunchEventEmitted: false,
        totalPlannedDrones: 0,
        droneShotCounter: 0,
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

      // Distribute into 3 waves across t = [1.6s .. 3.4s] snapped to tick steps
      const waveCount = Math.min(3, allSizes.length);
      const waveOffset = Math.floor(rng.range(0, 3)) * SIM_TICK_DT; // 0, 0.2, or 0.4s stagger
      const waveTimes = [
        round2(1.6 + waveOffset),
        round2(2.4 + waveOffset * 0.5),
        round2(3.0 + waveOffset),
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
  const entities: SimEntity[] = [];
  const events: BattleEvent[] = [];
  const snapshots: BattleSnapshot[] = [];
  let eventSeq = 0;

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

  pushEvent(0, 'warp_in', {
    position: atkSpawn.centroid,
    side: 'attacker',
    label: `${setup.attacker.playerName} arrives at ${setup.planetName}`,
  });
  pushEvent(0, 'warp_in', {
    position: defSpawn.centroid,
    side: 'defender',
    label: `${setup.defender.playerName} forms defensive perimeter`,
  });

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
    const specialFactor = getSubsystemFactor(target, 3);
    if (targetSpecial.pointDefenseRate > 0 && specialFactor > 0.01) {
      const pdScale = 0.35 + 0.65 * specialFactor;
      let interceptChance = 0;
      if (weaponId === 'heavy_torpedo' || attacker.meta.isDrone) {
        interceptChance = targetSpecial.pointDefenseRate * pdScale;
      } else if (attacker.meta.hullId === 'striker') {
        interceptChance = targetSpecial.pointDefenseRate * 0.35 * pdScale;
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

    // Dispersion Matrix caps individual hit damage (temporarily disabled while hacked; degrades only if hull & special severely damaged)
    const dispersionActive =
      targetSpecial.damageCapPerHit !== null &&
      !target.hacked &&
      (specialFactor > 0 || target.hp > target.meta.maxHp * 0.55);
    if (dispersionActive && targetSpecial.damageCapPerHit !== null) {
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

    target.lastDamagedTime = time;
    attacker.meta.totalDamageDealt = round2(attacker.meta.totalDamageDealt + totalApplied);

    // Localized impact zone & non-lethal subsystem damage for non-drone ships
    let hitInfo: { localHitOffset: [number, number, number]; hitZone: HitZone } | null = null;
    if (!target.meta.isDrone && (shieldAbsorbed > 1 || actualHullDmg > 1)) {
      hitInfo = computeLocalHitInfo(attacker, target, rng);
    }

    if (
      shieldAbsorbed > 3 &&
      !target.meta.isDrone &&
      time - target.lastShieldHitEventTime >= 0.45
    ) {
      target.lastShieldHitEventTime = time;
      pushEvent(time, 'shield_hit', {
        actorId: attacker.meta.id,
        targetId: target.meta.id,
        position: [round2(target.x), round2(target.y), round2(target.z)],
        weaponId,
        damage: round2(shieldAbsorbed),
        side: target.meta.side,
        hitZone: hitInfo?.hitZone,
        localHitOffset: hitInfo?.localHitOffset,
      });
    }

    // Hull breach decals + localized subsystem damage when armor is penetrated (ship still alive)
    if (!target.meta.isDrone && target.hp > 0 && actualHullDmg > 0 && hitInfo) {
      const heavyThreshold = Math.max(4, target.meta.maxHp * 0.025);
      if (actualHullDmg >= heavyThreshold && time - target.lastHullBreachEventTime >= 0.45) {
        target.lastHullBreachEventTime = time;
        pushEvent(time, 'hull_breach', {
          actorId: attacker.meta.id,
          targetId: target.meta.id,
          position: [round2(target.x), round2(target.y), round2(target.z)],
          weaponId,
          damage: round2(actualHullDmg),
          side: target.meta.side,
          hitZone: hitInfo.hitZone,
          localHitOffset: hitInfo.localHitOffset,
        });
      }

      // Route localized structural trauma into the struck subsystem without subtracting extra hull HP
      const subIdx = chooseSubsystemForZone(hitInfo.hitZone, target, rng);
      const subScale =
        weaponId === 'beam_lance' || weaponId === 'rail_artillery' || weaponId === 'heavy_torpedo'
          ? 0.92
          : 0.72;
      const subDmg = actualHullDmg * subScale;
      if (target.subHp[subIdx] > 0 && subDmg > 0) {
        target.subHp[subIdx] = Math.max(0, target.subHp[subIdx] - subDmg);
        const subPct = Math.round(
          clamp((target.subHp[subIdx] / Math.max(1, target.subMaxHp[subIdx])) * 100, 0, 100),
        );
        const subId = SUBSYSTEM_IDS[subIdx];

        if (subPct <= 50 && !target.subDamagedEmitted[subIdx] && subPct > 0) {
          target.subDamagedEmitted[subIdx] = true;
          pushEvent(time, 'module_damaged', {
            actorId: target.meta.id,
            targetId: attacker.meta.id,
            position: [round2(target.x), round2(target.y), round2(target.z)],
            weaponId,
            damage: round2(subDmg),
            side: target.meta.side,
            hitZone: hitInfo.hitZone,
            localHitOffset: hitInfo.localHitOffset,
            subsystem: subId,
            subsystemPct: subPct,
            label: `${target.meta.blueprintName}: ${SUBSYSTEM_LABELS[subId]} damaged (${subPct}%)`,
          });
        } else if (subPct === 0 && !target.subDestroyedEmitted[subIdx]) {
          target.subDamagedEmitted[subIdx] = true;
          target.subDestroyedEmitted[subIdx] = true;
          if (subIdx === 3 && target.cloaked) {
            target.cloaked = false;
            target.cloakRemaining = 0;
          }
          pushEvent(time, 'module_destroyed', {
            actorId: target.meta.id,
            targetId: attacker.meta.id,
            position: [round2(target.x), round2(target.y), round2(target.z)],
            weaponId,
            damage: round2(subDmg),
            side: target.meta.side,
            hitZone: hitInfo.hitZone,
            localHitOffset: hitInfo.localHitOffset,
            subsystem: subId,
            subsystemPct: 0,
            label: `${target.meta.blueprintName}: ${SUBSYSTEM_LABELS[subId]} destroyed`,
          });
        }
      }
    }

    if (target.hp <= 0) {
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
        lastHullBreachEventTime: -999,
        subHp: [1, 1, 1, 1],
        subMaxHp: [1, 1, 1, 1],
        subDamagedEmitted: [false, false, false, false],
        subDestroyedEmitted: [false, false, false, false],
        alive: true,
        active: true,
        orbitPhase: rng.range(0, Math.PI * 2),
        orbitSign: rng.chance(0.5) ? 1 : -1,
        strafeY: rng.range(-1, 1),
        plannedWaves: [],
        droneLaunchEventEmitted: true,
        totalPlannedDrones: 0,
        droneShotCounter: 0,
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

  if (atkSpawn.shipCount === 0 || defSpawn.shipCount === 0) {
    currentTime = SIM_TICK_DT;
    recordSnapshot(currentTime);
    combatEndedAt = 0;
  } else {
    for (let step = 1; step <= maxSteps; step++) {
      currentTime = round2(step * SIM_TICK_DT);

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

      // Count alive entities per side
      let atkAlive = 0;
      let defAlive = 0;
      for (let i = 0; i < attackerList.length; i++) {
        if (attackerList[i].alive && attackerList[i].active) atkAlive++;
      }
      for (let i = 0; i < defenderList.length; i++) {
        if (defenderList[i].alive && defenderList[i].active) defAlive++;
      }

      if (combatEndedAt === null && (atkAlive === 0 || defAlive === 0)) {
        combatEndedAt = currentTime;
      }

      // 2. Update timers, cloaks, hacking, shield regen, and steering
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

        // Light shield regen when out of fire, not hacked, and shield generator intact
        const shieldGenFactor = getSubsystemFactor(e, 2);
        if (
          !e.hacked &&
          shieldGenFactor > 0 &&
          e.meta.maxShield > 0 &&
          e.shield < e.meta.maxShield &&
          currentTime - e.lastDamagedTime >= 5.0
        ) {
          e.shield = Math.min(
            e.meta.maxShield,
            e.shield + e.meta.maxShield * 0.015 * shieldGenFactor * SIM_TICK_DT,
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

        // Desired velocity / 3D steering
        let desiredX: number;
        let desiredY: number;
        let desiredZ: number;

        if (target) {
          const dx = target.x - e.x;
          const dy = target.y - e.y;
          const dz = target.z - e.z;
          const dist = Math.hypot(dx, dy, dz) || 1;
          const prefRange = getPreferredRange(e);

          // Unit vector toward target
          const nx = dx / dist;
          const ny = dy / dist;
          const nz = dz / dist;

          // Tangent vector in XZ plane for orbiting/strafing
          const tx = -nz * e.orbitSign;
          const tz = nx * e.orbitSign;
          const bob = Math.sin(currentTime * (e.meta.isDrone ? 1.8 : 0.7) + e.orbitPhase);

          if (dist > prefRange * 1.15) {
            // Approach with subtle flanking weave
            const weave = e.meta.hullId === 'striker' || e.meta.isDrone ? 0.35 : 0.14;
            desiredX = nx + tx * weave;
            desiredY = ny + bob * weave * 0.5;
            desiredZ = nz + tz * weave;
          } else if (dist < prefRange * 0.65 && e.meta.hullId === 'artillery') {
            // Artillery kites back slightly while firing
            desiredX = -nx * 0.6 + tx * 0.75;
            desiredY = bob * 0.25;
            desiredZ = -nz * 0.6 + tz * 0.75;
          } else {
            // Orbit / dogfight sweep around engagement envelope
            const radialPull = clamp((dist - prefRange) / Math.max(10, prefRange), -0.4, 0.5);
            const vertAmp = e.meta.isDrone || e.meta.hullId === 'striker' ? 0.45 : 0.18;
            desiredX = tx * 0.9 + nx * radialPull;
            desiredY = ny * 0.4 + bob * vertAmp + e.strafeY * 0.12;
            desiredZ = tz * 0.9 + nz * radialPull;
          }
        } else {
          // Victory glide forward
          const dirX = e.meta.side === 'attacker' ? 1 : -1;
          desiredX = dirX;
          desiredY = Math.sin(currentTime * 0.5 + e.orbitPhase) * 0.1;
          desiredZ = Math.cos(currentTime * 0.4 + e.orbitPhase) * 0.18;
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

        // Soft arena containment
        if (Math.abs(e.x) > 250) desiredX -= Math.sign(e.x) * 0.6;
        if (Math.abs(e.y) > 78) desiredY -= Math.sign(e.y) * 0.6;
        if (Math.abs(e.z) > 140) desiredZ -= Math.sign(e.z) * 0.6;

        // Normalize desired direction
        const dLen = Math.hypot(desiredX, desiredY, desiredZ) || 1;
        desiredX /= dLen;
        desiredY /= dLen;
        desiredZ /= dLen;

        // Smooth heading turn using turnRate (degrades when engines subsystem damaged)
        const engineFactor = getSubsystemFactor(e, 0);
        const turnAlpha = clamp(
          e.turnRate * (0.4 + 0.6 * engineFactor) * SIM_TICK_DT * 0.65,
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

        // Integrate velocity and position (crippled engines slow ship to ~35% cruise)
        const speedMult = (e.hacked ? 0.65 : 1.0) * (0.35 + 0.65 * engineFactor);
        const targetSpeed = e.maxSpeed * speedMult;
        e.vx = e.vx * 0.6 + e.fx * targetSpeed * 0.4;
        e.vy = e.vy * 0.6 + e.fy * targetSpeed * 0.4;
        e.vz = e.vz * 0.6 + e.fz * targetSpeed * 0.4;

        e.x += e.vx * SIM_TICK_DT;
        e.y += e.vy * SIM_TICK_DT;
        e.z += e.vz * SIM_TICK_DT;

        const q = forwardToQuaternion(e.fx, e.fy, e.fz);
        e.qx = q.x;
        e.qy = q.y;
        e.qz = q.z;
        e.qw = q.w;
      }

      // 3. Special abilities (Hack Suite) & Weapon Firing
      if (combatEndedAt === null) {
        for (let i = 0; i < entities.length; i++) {
          const e = entities[i];
          if (!e.alive || !e.active) continue;

          const enemies = e.meta.side === 'attacker' ? defenderList : attackerList;
          const special = SPECIALS[e.meta.specialId];

          // Cyber Hack Suite EMP pulse (degrades or disables when special pod destroyed)
          const specialSubFactor = getSubsystemFactor(e, 3);
          if (special.hackCooldownSec > 0 && !e.hacked && specialSubFactor > 0) {
            e.hackCooldownTimer -= SIM_TICK_DT * (0.5 + 0.5 * specialSubFactor);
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

          // Weapon cooldown (halved while hacked; crippled weapons fall back to 45% reserve rate)
          const weaponSubFactor = getSubsystemFactor(e, 1);
          const cdRate = (e.hacked ? 0.5 : 1.0) * (0.45 + 0.55 * weaponSubFactor);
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
              const effEvasion = hitTarget.evasion * (0.35 + 0.65 * getSubsystemFactor(hitTarget, 0));
              const hitChance = computeHitChance(effEvasion, weapon.trackingBonus);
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
            const effEvasion = target.evasion * (0.35 + 0.65 * getSubsystemFactor(target, 0));
            const hitChance = computeHitChance(effEvasion, weapon.trackingBonus);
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
    summary,
  };
}
