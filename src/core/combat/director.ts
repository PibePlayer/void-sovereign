import { Mulberry32 } from '../prng';
import {
  BattleEntityMeta,
  BattleEvent,
  BattleLog,
  BattleSnapshot,
  CameraScript,
  CameraShot,
  CameraShotType,
  EntityFrameState,
  TimelineBeat,
  WeaponId,
} from '../types';

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

const HEAVY_WHIP_WEAPONS = new Set<WeaponId>([
  'beam_lance',
  'rail_artillery',
  'heavy_torpedo',
]);

const SECONDARY_WHIP_WEAPONS = new Set<WeaponId>([
  'plasma_cannon',
  'disruptor_arc',
  'flak_battery',
]);

function findSnapshotAt(snapshots: BattleSnapshot[], time: number): BattleSnapshot | null {
  if (snapshots.length === 0) return null;
  let lo = 0;
  let hi = snapshots.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (snapshots[mid].time < time) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  if (lo > 0) {
    const prevDiff = Math.abs(snapshots[lo - 1].time - time);
    const currDiff = Math.abs(snapshots[lo].time - time);
    return prevDiff <= currDiff ? snapshots[lo - 1] : snapshots[lo];
  }
  return snapshots[lo];
}

function isEntityAliveDuring(
  meta: BattleEntityMeta | undefined,
  startTime: number,
  endTime: number,
): boolean {
  if (!meta) return false;
  const spawned = meta.spawnTime <= startTime + 1e-6;
  const notDeadBeforeEnd = meta.deathTime === null || meta.deathTime >= endTime - 0.05;
  return spawned && notDeadBeforeEnd;
}

/**
 * Returns true if the entity is cloaked on any snapshot covering [startTime, endTime]
 * (including the snapshot immediately at or preceding startTime).
 */
function isEntityCloakedDuring(
  log: BattleLog,
  entityIndex: number,
  startTime: number,
  endTime: number,
): boolean {
  const snapshots = log.snapshots;
  if (snapshots.length === 0) return false;

  // Binary search for first snapshot with time >= startTime
  let lo = 0;
  let hi = snapshots.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (snapshots[mid].time < startTime - 1e-6) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  // If startTime falls strictly between snapshots[lo - 1] and snapshots[lo], check lo - 1 too
  let startIdx = lo;
  if (startIdx > 0 && snapshots[startIdx].time > startTime + 1e-6) {
    startIdx = startIdx - 1;
  }

  let checkedAny = false;
  for (let i = startIdx; i < snapshots.length; i++) {
    const snap = snapshots[i];
    if (snap.time > endTime + 1e-6 && checkedAny) {
      break;
    }
    checkedAny = true;
    const frame = snap.entities[entityIndex];
    if (frame && frame.cloaked) {
      return true;
    }
    if (snap.time >= endTime - 1e-6) {
      break;
    }
  }
  return false;
}

/**
 * Clamps lookOffset magnitude to <= maxRatio of the closest camera distance so
 * narrow telephoto FOVs never push the focus ship off-screen.
 */
function clampLookOffset(
  lookOffset: [number, number, number],
  offset: [number, number, number],
  endOffset?: [number, number, number],
  maxRatio = 0.24,
): [number, number, number] {
  const startDist = Math.hypot(offset[0], offset[1], offset[2]);
  const endDist = endOffset ? Math.hypot(endOffset[0], endOffset[1], endOffset[2]) : startDist;
  const minDist = Math.min(startDist, endDist);
  const maxMag = Math.max(0.5, minDist * maxRatio);
  const curMag = Math.hypot(lookOffset[0], lookOffset[1], lookOffset[2]);
  if (curMag <= maxMag || curMag < 1e-6) {
    return lookOffset;
  }
  const s = maxMag / curMag;
  return [round2(lookOffset[0] * s), round2(lookOffset[1] * s), round2(lookOffset[2] * s)];
}

function findAliveEntities(
  log: BattleLog,
  snapshot: BattleSnapshot | null,
): { meta: BattleEntityMeta; frame: EntityFrameState }[] {
  if (!snapshot) return [];
  const result: { meta: BattleEntityMeta; frame: EntityFrameState }[] = [];
  const len = Math.min(log.entities.length, snapshot.entities.length);
  for (let i = 0; i < len; i++) {
    const frame = snapshot.entities[i];
    if (frame.alive) {
      result.push({ meta: log.entities[i], frame });
    }
  }
  return result;
}

function findEntitiesAliveAcross(
  log: BattleLog,
  startTime: number,
  endTime: number,
  excludeCloaked = true,
): { meta: BattleEntityMeta; frame: EntityFrameState }[] {
  const midTime = (startTime + endTime) * 0.5;
  const snap = findSnapshotAt(log.snapshots, midTime);
  if (!snap) return [];

  const result: { meta: BattleEntityMeta; frame: EntityFrameState }[] = [];
  const len = Math.min(log.entities.length, snap.entities.length);
  for (let i = 0; i < len; i++) {
    const meta = log.entities[i];
    const frame = snap.entities[i];
    if (!frame.alive || !isEntityAliveDuring(meta, startTime, endTime)) continue;
    if (excludeCloaked && isEntityCloakedDuring(log, i, startTime, endTime)) continue;
    result.push({ meta, frame });
  }
  return result;
}

function getEntityFrameAt(
  log: BattleLog,
  entityIndexMap: Map<string, number>,
  entityId: string,
  time: number,
): EntityFrameState | null {
  const idx = entityIndexMap.get(entityId);
  if (idx === undefined) return null;
  const snap = findSnapshotAt(log.snapshots, time);
  if (!snap) return null;
  return snap.entities[idx] ?? null;
}

function computeFleetArrivalCentroid(
  log: BattleLog,
  side: 'attacker' | 'defender',
): [number, number, number] {
  const snap0 = log.snapshots[0];
  if (snap0) {
    let sx = 0;
    let sy = 0;
    let sz = 0;
    let count = 0;
    const len = Math.min(log.entities.length, snap0.entities.length);
    for (let i = 0; i < len; i++) {
      const m = log.entities[i];
      if (m.side === side && !m.isDrone) {
        const f = snap0.entities[i];
        sx += f.x;
        sy += f.y;
        sz += f.z;
        count++;
      }
    }
    if (count > 0) {
      return [round2(sx / count), round2(sy / count), round2(sz / count)];
    }
  }
  const warpEv = log.events.find((e) => e.type === 'warp_in' && e.side === side);
  if (warpEv) return warpEv.position;
  return side === 'attacker' ? [-175, 0, 0] : [175, 0, 0];
}

function computeClusterCenter(
  log: BattleLog,
  startTime: number,
  endTime: number,
  windowEvents: BattleEvent[],
  metaMap: Map<string, BattleEntityMeta>,
  entityIndexMap: Map<string, number>,
): { pos: [number, number, number]; focusEntityId?: string; secondaryEntityId?: string } {
  const midTime = (startTime + endTime) * 0.5;
  const isVis = (id: string | undefined): boolean => {
    if (!id) return false;
    const m = metaMap.get(id);
    const idx = entityIndexMap.get(id);
    return (
      !!m &&
      idx !== undefined &&
      isEntityAliveDuring(m, startTime, endTime) &&
      !isEntityCloakedDuring(log, idx, startTime, endTime)
    );
  };

  const combatEvents = windowEvents.filter(
    (e) =>
      e.type === 'flak_burst' ||
      e.type === 'ship_destroyed' ||
      e.type === 'weapon_fire' ||
      e.type === 'hack_pulse',
  );
  if (combatEvents.length > 0) {
    let bestEv = combatEvents[0];
    let bestDensity = -1;
    const sampleStep = Math.max(1, Math.floor(combatEvents.length / 25));
    for (let i = 0; i < combatEvents.length; i += sampleStep) {
      const a = combatEvents[i];
      let density = a.type === 'flak_burst' ? 3 : a.type === 'ship_destroyed' ? 2.5 : 1;
      for (let j = 0; j < combatEvents.length; j += sampleStep) {
        const b = combatEvents[j];
        const dx = a.position[0] - b.position[0];
        const dy = a.position[1] - b.position[1];
        const dz = a.position[2] - b.position[2];
        if (dx * dx + dy * dy + dz * dz <= 70 * 70) {
          density += 1;
        }
      }
      if (density > bestDensity) {
        bestDensity = density;
        bestEv = a;
      }
    }
    const actorAlive = isVis(bestEv.actorId) ? bestEv.actorId : undefined;
    const targetAlive = isVis(bestEv.targetId) ? bestEv.targetId : undefined;
    return {
      pos: [round2(bestEv.position[0]), round2(bestEv.position[1]), round2(bestEv.position[2])],
      focusEntityId: actorAlive ?? targetAlive,
      secondaryEntityId: actorAlive ? targetAlive : undefined,
    };
  }

  const alive = findEntitiesAliveAcross(log, startTime, endTime, true);
  if (alive.length === 0) {
    const snap = findSnapshotAt(log.snapshots, midTime);
    const snapAlive = findAliveEntities(log, snap);
    if (snapAlive.length === 0) {
      return { pos: [0, 0, 0] };
    }
    let sx = 0;
    let sy = 0;
    let sz = 0;
    for (const item of snapAlive) {
      sx += item.frame.x;
      sy += item.frame.y;
      sz += item.frame.z;
    }
    return {
      pos: [round2(sx / snapAlive.length), round2(sy / snapAlive.length), round2(sz / snapAlive.length)],
    };
  }
  let sx = 0;
  let sy = 0;
  let sz = 0;
  for (const item of alive) {
    sx += item.frame.x;
    sy += item.frame.y;
    sz += item.frame.z;
  }
  return {
    pos: [round2(sx / alive.length), round2(sy / alive.length), round2(sz / alive.length)],
    focusEntityId: alive[0].meta.id,
  };
}

function pickHeroCapital(
  log: BattleLog,
  startTime: number,
  endTime: number,
  lastFocusId: string | undefined,
  preferredSide?: 'attacker' | 'defender',
  firingIds?: Set<string>,
): { meta: BattleEntityMeta; frame: EntityFrameState } | null {
  const alive = findEntitiesAliveAcross(log, startTime, endTime, true).filter(
    (item) => !item.meta.isDrone,
  );
  if (alive.length === 0) return null;

  let best = alive[0];
  let bestScore = -Infinity;
  for (const item of alive) {
    let score = item.meta.cost;
    if (item.meta.hullId === 'dreadnaught') score += 340;
    else if (item.meta.hullId === 'battleship') score += 240;
    else if (item.meta.hullId === 'factory') score += 200;
    else if (item.meta.hullId === 'cruiser') score += 90;
    else if (item.meta.hullId === 'artillery') score += 75;
    if (item.frame.targetId) score += 65;
    if (firingIds && firingIds.has(item.meta.id)) score += 95;
    if (preferredSide && item.meta.side === preferredSide) score += 90;
    if (item.meta.id === lastFocusId) score -= 220;
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best;
}

function pickOverShoulderActor(
  log: BattleLog,
  startTime: number,
  endTime: number,
  lastFocusId: string | undefined,
  firingIds?: Set<string>,
): { meta: BattleEntityMeta; frame: EntityFrameState } | null {
  const alive = findEntitiesAliveAcross(log, startTime, endTime, true).filter(
    (item) => !item.meta.isDrone,
  );
  if (alive.length === 0) return null;

  const preferred = alive.filter(
    (item) =>
      item.meta.hullId === 'cruiser' ||
      item.meta.hullId === 'artillery' ||
      item.meta.hullId === 'gunship',
  );
  const pool = preferred.length > 0 ? preferred : alive;

  let best = pool[0];
  let bestScore = -Infinity;
  for (const item of pool) {
    let score = 0;
    if (item.meta.hullId === 'cruiser') score += 110;
    else if (item.meta.hullId === 'artillery') score += 105;
    else if (item.meta.hullId === 'gunship') score += 95;
    else score += 60;
    if (item.frame.targetId) score += 85;
    if (firingIds && firingIds.has(item.meta.id)) score += 90;
    if (item.meta.kills > 0) score += Math.min(50, item.meta.kills * 12);
    if (item.meta.id === lastFocusId) score -= 180;
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best;
}

function pickDogfightActor(
  log: BattleLog,
  startTime: number,
  endTime: number,
  lastFocusId: string | undefined,
): { meta: BattleEntityMeta; frame: EntityFrameState } | null {
  const alive = findEntitiesAliveAcross(log, startTime, endTime, true);
  if (alive.length === 0) return null;

  const agile = alive.filter(
    (item) =>
      item.meta.hullId === 'striker' ||
      item.meta.hullId === 'gunship' ||
      item.meta.isDrone,
  );
  const pool = agile.length > 0 ? agile : alive;

  let best = pool[0];
  let bestScore = -Infinity;
  for (const item of pool) {
    let score = 0;
    if (!item.meta.isDrone && item.meta.hullId === 'striker') score += 120;
    else if (!item.meta.isDrone && item.meta.hullId === 'gunship') score += 95;
    else if (item.meta.isDrone) score += 50;
    if (item.frame.targetId) score += 75;
    if (item.meta.kills > 0) score += Math.min(60, item.meta.kills * 15);
    if (item.meta.id === lastFocusId) score -= 160;
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best;
}

function pickSwarmActor(
  log: BattleLog,
  startTime: number,
  endTime: number,
  carrierId?: string,
): { meta: BattleEntityMeta; frame: EntityFrameState; swarmCenter: [number, number, number] } | null {
  const alive = findEntitiesAliveAcross(log, startTime, endTime, true);
  const drones = alive.filter((item) => item.meta.isDrone);
  if (drones.length > 0) {
    let sx = 0;
    let sy = 0;
    let sz = 0;
    for (const d of drones) {
      sx += d.frame.x;
      sy += d.frame.y;
      sz += d.frame.z;
    }
    const cx = sx / drones.length;
    const cy = sy / drones.length;
    const cz = sz / drones.length;

    // Pick a vibrant drone near the swarm heart that has a live target
    let best = drones[0];
    let bestScore = -Infinity;
    for (const d of drones) {
      const dist = Math.hypot(d.frame.x - cx, d.frame.y - cy, d.frame.z - cz);
      let score = -dist;
      if (d.frame.targetId) score += 45;
      if (score > bestScore) {
        bestScore = score;
        best = d;
      }
    }
    return {
      meta: best.meta,
      frame: best.frame,
      swarmCenter: [round2(cx), round2(cy), round2(cz)],
    };
  }

  // Fallback to live non-cloaked carrier factory if drones haven't survived the full window
  if (carrierId) {
    const carrier = alive.find((item) => item.meta.id === carrierId);
    if (carrier) {
      return {
        meta: carrier.meta,
        frame: carrier.frame,
        swarmCenter: [carrier.frame.x, carrier.frame.y, carrier.frame.z],
      };
    }
  }
  return null;
}

function pickWhipPanPair(
  log: BattleLog,
  startTime: number,
  endTime: number,
  windowEvents: BattleEvent[],
  metaMap: Map<string, BattleEntityMeta>,
  entityIndexMap: Map<string, number>,
  lastFocusId: string | undefined,
): {
  shooter: BattleEntityMeta;
  target: BattleEntityMeta;
  weaponId: WeaponId;
  shooterFrame: EntityFrameState;
  targetFrame: EntityFrameState;
} | null {
  const midTime = (startTime + endTime) * 0.5;
  const fireEvents = windowEvents.filter(
    (e) => e.type === 'weapon_fire' && e.actorId && e.targetId && e.weaponId,
  );

  let bestEv: BattleEvent | null = null;
  let bestScore = -Infinity;

  for (const ev of fireEvents) {
    const shooter = metaMap.get(ev.actorId!);
    const target = metaMap.get(ev.targetId!);
    const shooterIdx = entityIndexMap.get(ev.actorId!);
    const targetIdx = entityIndexMap.get(ev.targetId!);
    if (!shooter || !target || shooterIdx === undefined || targetIdx === undefined) continue;
    if (!isEntityAliveDuring(shooter, startTime, endTime)) continue;
    if (!isEntityAliveDuring(target, startTime, endTime)) continue;
    if (isEntityCloakedDuring(log, shooterIdx, startTime, endTime)) continue;
    if (isEntityCloakedDuring(log, targetIdx, startTime, endTime)) continue;

    let score = 0;
    if (HEAVY_WHIP_WEAPONS.has(ev.weaponId!)) score += 200;
    else if (SECONDARY_WHIP_WEAPONS.has(ev.weaponId!)) score += 90;
    else score += 20;

    if (!shooter.isDrone) score += 70;
    if (!target.isDrone) score += 70;
    score += Math.min(120, (shooter.cost + target.cost) * 0.25);
    if (shooter.id === lastFocusId) score -= 140;

    if (score > bestScore) {
      bestScore = score;
      bestEv = ev;
    }
  }

  if (bestEv) {
    const shooter = metaMap.get(bestEv.actorId!)!;
    const target = metaMap.get(bestEv.targetId!)!;
    const shooterFrame = getEntityFrameAt(log, entityIndexMap, shooter.id, midTime);
    const targetFrame = getEntityFrameAt(log, entityIndexMap, target.id, midTime);
    if (shooterFrame && targetFrame) {
      return {
        shooter,
        target,
        weaponId: bestEv.weaponId!,
        shooterFrame,
        targetFrame,
      };
    }
  }

  // Fallback: pick any alive, non-cloaked heavy-weapon ship locked onto an alive, non-cloaked target
  const alive = findEntitiesAliveAcross(log, startTime, endTime, true).filter(
    (item) => !item.meta.isDrone && item.frame.targetId,
  );
  let bestFallback: {
    shooter: BattleEntityMeta;
    target: BattleEntityMeta;
    shooterFrame: EntityFrameState;
    targetFrame: EntityFrameState;
    score: number;
  } | null = null;

  for (const item of alive) {
    const tgtMeta = metaMap.get(item.frame.targetId!);
    const tgtIdx = entityIndexMap.get(item.frame.targetId!);
    if (!tgtMeta || tgtIdx === undefined) continue;
    if (!isEntityAliveDuring(tgtMeta, startTime, endTime)) continue;
    if (isEntityCloakedDuring(log, tgtIdx, startTime, endTime)) continue;
    const tgtFrame = getEntityFrameAt(log, entityIndexMap, tgtMeta.id, midTime);
    if (!tgtFrame) continue;
    let score = item.meta.cost + tgtMeta.cost * 0.5;
    if (HEAVY_WHIP_WEAPONS.has(item.meta.weaponId)) score += 160;
    if (item.meta.id === lastFocusId) score -= 120;
    if (!bestFallback || score > bestFallback.score) {
      bestFallback = {
        shooter: item.meta,
        target: tgtMeta,
        shooterFrame: item.frame,
        targetFrame: tgtFrame,
        score,
      };
    }
  }

  if (bestFallback) {
    return {
      shooter: bestFallback.shooter,
      target: bestFallback.target,
      weaponId: bestFallback.shooter.weaponId,
      shooterFrame: bestFallback.shooterFrame,
      targetFrame: bestFallback.targetFrame,
    };
  }
  return null;
}

function pickWinningFlagship(
  log: BattleLog,
  startTime = 0,
): {
  meta: BattleEntityMeta;
  frame: EntityFrameState;
} | null {
  const finalSnap = log.snapshots[log.snapshots.length - 1] ?? null;
  const alive = findAliveEntities(log, finalSnap).filter(
    (a) =>
      a.meta.spawnTime <= startTime + 1e-6 &&
      !isEntityCloakedDuring(log, a.frame.entityIndex, startTime, log.duration),
  );
  if (alive.length === 0) return null;

  const nonDrones = alive.filter((a) => !a.meta.isDrone);
  const pool = nonDrones.length > 0 ? nonDrones : alive;

  let best = pool[0];
  let bestScore = -Infinity;
  for (const item of pool) {
    let score = item.meta.cost * 2 + item.meta.totalDamageDealt * 0.1;
    if (log.winner !== 'draw' && item.meta.side === log.winner) score += 500;
    if (item.meta.id === log.summary.mvpEntityId) score += 150;
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best;
}

function buildBeats(log: BattleLog): TimelineBeat[] {
  const beats: TimelineBeat[] = [];
  const metaMap = new Map<string, BattleEntityMeta>();
  for (const m of log.entities) {
    metaMap.set(m.id, m);
  }

  // 1. Warp-In beat at earliest arrival
  const warpEv = log.events.find((e) => e.type === 'warp_in');
  if (warpEv) {
    beats.push({
      time: round2(warpEv.time),
      label: `Salto FTL sobre ${log.setup.planetName}`,
      severity: 'info',
      eventType: 'warp_in',
    });
  }

  // 2. Drone launch beat
  const droneLaunches = log.events.filter((e) => e.type === 'drone_launch');
  if (droneLaunches.length > 0) {
    const first = droneLaunches[0];
    const totalDrones = log.summary.attacker.dronesLaunched + log.summary.defender.dronesLaunched;
    beats.push({
      time: round2(first.time),
      label:
        totalDrones > 0
          ? `Despliegue de Enjambre (${totalDrones} drones autónomos)`
          : 'Despliegue de Enjambre',
      severity: 'tactical',
      eventType: 'drone_launch',
    });
  }

  // 3. First contact beat
  const firstContact = log.events.find((e) => e.type === 'first_contact');
  if (firstContact) {
    const actor = firstContact.actorId ? metaMap.get(firstContact.actorId) : undefined;
    const target = firstContact.targetId ? metaMap.get(firstContact.targetId) : undefined;
    beats.push({
      time: round2(firstContact.time),
      label:
        actor && target
          ? `Primer Contacto: ${actor.blueprintName} abre fuego contra ${target.blueprintName}`
          : 'Primer Contacto',
      severity: 'tactical',
      eventType: 'first_contact',
    });
  }

  // 4. Cloak reveal beats (consolidate within 5s windows to keep timeline readable)
  const cloakEvents = log.events.filter((e) => e.type === 'cloak_reveal');
  let lastCloakBeatTime = -999;
  for (const ev of cloakEvents) {
    if (ev.time - lastCloakBeatTime >= 5.0) {
      lastCloakBeatTime = ev.time;
      const actor = ev.actorId ? metaMap.get(ev.actorId) : undefined;
      beats.push({
        time: round2(ev.time),
        label: actor
          ? `Emboscada Furtiva: ${actor.blueprintName} rompe camuflaje`
          : 'Escuadrón Furtivo Revelado',
        severity: 'tactical',
        eventType: 'cloak_reveal',
      });
    }
  }

  // 5. Capital destruction beats (every Battleship / Dreadnaught / Factory kill!)
  const capKills = log.events.filter((e) => e.type === 'capital_destroyed');
  for (const ev of capKills) {
    const victim = ev.actorId ? metaMap.get(ev.actorId) : undefined;
    beats.push({
      time: round2(ev.time),
      label: victim
        ? `Capital Destruido: ${victim.blueprintName}`
        : 'Buque Capital Destruido',
      severity: 'critical',
      eventType: 'capital_destroyed',
    });
  }

  // 6. Battle end beat
  const endEv = log.events.find((e) => e.type === 'battle_end');
  const winnerLabel =
    log.winner === 'attacker'
      ? `Victoria de ${log.setup.attacker.playerName}`
      : log.winner === 'defender'
        ? `Victoria de ${log.setup.defender.playerName}`
        : 'Empate Mutuo';
  beats.push({
    time: round2(endEv ? endEv.time : log.duration),
    label: `Batalla Concluida — ${winnerLabel}`,
    severity: 'critical',
    eventType: 'battle_end',
  });

  beats.sort((a, b) => a.time - b.time);
  return beats;
}

interface ReservedWindow {
  startTime: number;
  endTime: number;
  event: BattleEvent;
}

function weaponActionLabel(weaponId: WeaponId): string {
  switch (weaponId) {
    case 'beam_lance':
      return 'Lanza de Haz';
    case 'rail_artillery':
      return 'Artillería de Riel';
    case 'heavy_torpedo':
      return 'Torpedos Pesados';
    case 'plasma_cannon':
      return 'Cañón de Plasma';
    case 'disruptor_arc':
      return 'Arco Disruptor';
    case 'flak_battery':
      return 'Batería Flak';
    default:
      return 'Fuego de Precisión';
  }
}

export function generateCameraScript(log: BattleLog): CameraScript {
  const duration = round2(Math.max(0.2, log.duration));
  const rng = new Mulberry32((log.seed ^ 0x5f3759df) >>> 0);
  const beats = buildBeats(log);

  const metaMap = new Map<string, BattleEntityMeta>();
  const entityIndexMap = new Map<string, number>();
  for (let i = 0; i < log.entities.length; i++) {
    metaMap.set(log.entities[i].id, log.entities[i]);
    entityIndexMap.set(log.entities[i].id, i);
  }

  let shotSeq = 0;
  const nextShotId = (): string => `shot-${++shotSeq}`;

  const atkArrivalCentroid = computeFleetArrivalCentroid(log, 'attacker');

  // Handle ultra-short battles gracefully
  if (duration <= 4.0) {
    const flagship = pickWinningFlagship(log, 0);
    const singleShot: CameraShot = {
      id: nextShotId(),
      startTime: 0,
      endTime: duration,
      act: 1,
      shotType: 'warp_arrival',
      anchorPos: flagship
        ? [flagship.frame.x, flagship.frame.y, flagship.frame.z]
        : atkArrivalCentroid,
      offset: [105, 8, 168],
      endOffset: [72, 2, 122],
      fov: 58,
      endFov: 46,
      rollDeg: -5,
      endRollDeg: 2,
      shakeIntensity: 0.14,
      lookOffset: [22, -6, -24],
      slowMoFactor: 1.0,
      caption: `Salto FTL: Combate sobre ${log.setup.planetName}`,
    };
    return { shots: [singleShot], beats, totalDuration: duration };
  }

  // Detect drone launches to shape Act I choreography
  const droneLaunches = log.events.filter((e) => e.type === 'drone_launch');
  const hasDroneSwarm = droneLaunches.length > 0;

  // Define 3-Act boundaries
  const baseAct1Target = hasDroneSwarm ? 11.0 : 9.5;
  const act1End = round2(
    duration >= 22 ? baseAct1Target : clamp(duration * 0.28, 3.0, baseAct1Target),
  );
  const targetAct3Len =
    duration >= 22 ? clamp(duration * 0.14, 6.0, 9.0) : clamp(duration * 0.28, 2.5, 6.0);
  const rawAct3Start = round2(Math.max(act1End + 1.0, duration - targetAct3Len));

  const shots: CameraShot[] = [];

  // =========================================================================
  // ACT 1: Hollywood FTL Warp Arrival -> Hero Bow Flyby -> Swarm Dive (0 .. act1End)
  // =========================================================================
  if (act1End >= 7.0) {
    // Shot 1: warp_arrival (0 .. 4.2s) — wider -Z-biased angle framing both arriving FTL streaks AND the sunlit planet
    const warpEnd = round2(clamp(4.2, 2.6, act1End - 2.6));
    shots.push({
      id: nextShotId(),
      startTime: 0,
      endTime: warpEnd,
      act: 1,
      shotType: 'warp_arrival',
      anchorPos: atkArrivalCentroid,
      offset: [105, 8, 168],
      endOffset: [72, 2, 122],
      fov: 58,
      endFov: 46,
      rollDeg: -5,
      endRollDeg: 2,
      shakeIntensity: 0.14,
      lookOffset: [22, -6, -24],
      slowMoFactor: 1.0,
      caption: `Salto FTL: ${log.setup.attacker.playerName} irrumpe sobre ${log.setup.planetName}`,
    });

    // Shot 2: bow_flyby (~4.2 .. 7.5s) — tight heroic low-angle telephoto skim across largest flagship
    const flybyEnd = hasDroneSwarm
      ? round2(clamp(7.5, warpEnd + 2.4, act1End - 2.4))
      : act1End >= 9.0
        ? round2(clamp(7.5, warpEnd + 2.4, act1End - 1.8))
        : act1End;

    const hero = pickHeroCapital(log, warpEnd, flybyEnd, undefined, 'attacker');
    const heroDir = hero && hero.meta.side === 'defender' ? -1 : 1;
    const heroScale = hero ? clamp(hero.meta.radius / 8.5, 0.85, 1.75) : 1.1;
    const heroTargetIdx = hero?.frame.targetId ? entityIndexMap.get(hero.frame.targetId) : undefined;
    const heroSecId =
      hero?.frame.targetId &&
      heroTargetIdx !== undefined &&
      isEntityAliveDuring(metaMap.get(hero.frame.targetId), warpEnd, flybyEnd) &&
      !isEntityCloakedDuring(log, heroTargetIdx, warpEnd, flybyEnd)
        ? hero.frame.targetId
        : undefined;

    shots.push({
      id: nextShotId(),
      startTime: warpEnd,
      endTime: flybyEnd,
      act: 1,
      shotType: 'bow_flyby',
      focusEntityId: hero?.meta.id,
      secondaryEntityId: heroSecId,
      anchorPos: hero ? [hero.frame.x, hero.frame.y, hero.frame.z] : atkArrivalCentroid,
      offset: [round2(24 * heroScale * heroDir), round2(-7 * heroScale), round2(22 * heroScale)],
      endOffset: [round2(-22 * heroScale * heroDir), round2(5 * heroScale), round2(28 * heroScale)],
      fov: 34,
      endFov: 30,
      rollDeg: round2(-4 * heroDir),
      endRollDeg: round2(3 * heroDir),
      shakeIntensity: 0.08,
      lookOffset: [round2(3.2 * heroScale * heroDir), round2(1.4 * heroScale), 0],
      slowMoFactor: 1.0,
      caption: hero
        ? `Pasada de Proa: ${hero.meta.blueprintName} carga baterías`
        : 'Pasada de Proa: Buque insignia entra en corredor de fuego',
    });

    // Shot 3: swarm_dive (~7.5 .. 11.0s) if Klyx drone launches exist; else opposing flagship broadside
    if (act1End - flybyEnd >= 1.6) {
      if (hasDroneSwarm) {
        const firstLaunch = droneLaunches[0];
        const swarmPick = pickSwarmActor(log, flybyEnd, act1End, firstLaunch.actorId);
        const carrierMeta = firstLaunch.actorId ? metaMap.get(firstLaunch.actorId) : undefined;
        const carrierIdx = firstLaunch.actorId ? entityIndexMap.get(firstLaunch.actorId) : undefined;
        const swarmDir = swarmPick && swarmPick.meta.side === 'defender' ? -1 : 1;
        const totalDrones =
          log.summary.attacker.dronesLaunched + log.summary.defender.dronesLaunched;

        shots.push({
          id: nextShotId(),
          startTime: flybyEnd,
          endTime: act1End,
          act: 1,
          shotType: 'swarm_dive',
          focusEntityId: swarmPick?.meta.id,
          secondaryEntityId:
            carrierMeta &&
            carrierIdx !== undefined &&
            isEntityAliveDuring(carrierMeta, flybyEnd, act1End) &&
            !isEntityCloakedDuring(log, carrierIdx, flybyEnd, act1End)
              ? carrierMeta.id
              : undefined,
          anchorPos: swarmPick ? swarmPick.swarmCenter : firstLaunch.position,
          offset: [round2(18 * swarmDir), 9, 26],
          endOffset: [round2(-15 * swarmDir), -6, 22],
          fov: 58,
          endFov: 50,
          rollDeg: 8,
          endRollDeg: -10,
          shakeIntensity: 0.24,
          lookOffset: [round2(4.5 * swarmDir), 1.0, 0],
          slowMoFactor: 1.0,
          caption:
            totalDrones > 0
              ? `Inmersión en Enjambre: ${totalDrones} drones emergen de ${carrierMeta?.blueprintName ?? 'Factoría Colmena'}`
              : 'Inmersión en Enjambre: Nube de drones inunda la línea de batalla',
        });
      } else {
        // Introduce opposing defender flagship preparing opening salvo
        const oppHero = pickHeroCapital(log, flybyEnd, act1End, hero?.meta.id, 'defender');
        const oppDir = oppHero && oppHero.meta.side === 'defender' ? -1 : 1;
        const oppScale = oppHero ? clamp(oppHero.meta.radius / 8.5, 0.85, 1.75) : 1.1;
        const oppTargetIdx = oppHero?.frame.targetId
          ? entityIndexMap.get(oppHero.frame.targetId)
          : undefined;

        shots.push({
          id: nextShotId(),
          startTime: flybyEnd,
          endTime: act1End,
          act: 1,
          shotType: 'capital_broadside',
          focusEntityId: oppHero?.meta.id,
          secondaryEntityId:
            oppHero?.frame.targetId &&
            oppTargetIdx !== undefined &&
            isEntityAliveDuring(metaMap.get(oppHero.frame.targetId), flybyEnd, act1End) &&
            !isEntityCloakedDuring(log, oppTargetIdx, flybyEnd, act1End)
              ? oppHero.frame.targetId
              : undefined,
          anchorPos: oppHero
            ? [oppHero.frame.x, oppHero.frame.y, oppHero.frame.z]
            : computeFleetArrivalCentroid(log, 'defender'),
          offset: [round2(34 * oppScale * oppDir), round2(-8 * oppScale), round2(44 * oppScale)],
          endOffset: [round2(24 * oppScale * oppDir), round2(-3 * oppScale), round2(34 * oppScale)],
          fov: 34,
          endFov: 29,
          rollDeg: round2(3 * oppDir),
          endRollDeg: round2(-2 * oppDir),
          shakeIntensity: 0.16,
          lookOffset: [round2(5.2 * oppScale * oppDir), round2(1.5 * oppScale), 0],
          slowMoFactor: 1.0,
          caption: oppHero
            ? `Andanada Inicial: ${oppHero.meta.blueprintName} apunta baterías principales`
            : 'Andanada Inicial: La línea defensiva abre fuego',
        });
      }
    }
  } else {
    shots.push({
      id: nextShotId(),
      startTime: 0,
      endTime: act1End,
      act: 1,
      shotType: 'warp_arrival',
      anchorPos: atkArrivalCentroid,
      offset: [105, 8, 168],
      endOffset: [72, 2, 122],
      fov: 58,
      endFov: 46,
      rollDeg: -5,
      endRollDeg: 2,
      shakeIntensity: 0.14,
      lookOffset: [22, -6, -24],
      slowMoFactor: 1.0,
      caption: `Salto FTL sobre ${log.setup.planetName}`,
    });
  }

  // =========================================================================
  // ACT 2: Peak Action (2.8..5.4s Energetic Cuts + 0.30x Slow-Mo Hull Fracture Kills)
  // =========================================================================
  const capKillEvents = log.events.filter(
    (e) => e.type === 'capital_destroyed' && e.time >= act1End + 0.25 && e.time <= duration - 2.2,
  );

  // Reserve non-overlapping slowmo_kill windows starting BEFORE deathTime (deathTime - 0.65)
  // and extending THROUGH rigid-body fracture (deathTime + 3.2)
  const slowMoWindows: ReservedWindow[] = [];
  const maxSlowMoEnd = round2(Math.max(act1End + 1.0, duration - 0.6));

  for (const ev of capKillEvents) {
    const victimMeta = ev.actorId ? metaMap.get(ev.actorId) : undefined;
    const minValidStart = victimMeta ? Math.max(act1End, victimMeta.spawnTime) : act1End;
    let wStart = round2(Math.max(minValidStart, ev.time - 0.65));
    let wEnd = round2(Math.min(maxSlowMoEnd, ev.time + 3.2));

    if (wStart >= ev.time - 0.05) {
      continue;
    }

    if (slowMoWindows.length > 0) {
      const prev = slowMoWindows[slowMoWindows.length - 1];
      if (wStart < prev.endTime) {
        if (ev.time - prev.event.time < 2.2) {
          prev.endTime = round2(
            Math.min(maxSlowMoEnd, Math.min(prev.startTime + 4.4, Math.max(prev.endTime, wEnd))),
          );
          continue;
        }
        const splitTime = round2(
          clamp(ev.time - 0.65, prev.event.time + 2.05, ev.time - 0.15),
        );
        prev.endTime = round2(Math.min(prev.endTime, splitTime));
        wStart = prev.endTime;
        wEnd = round2(Math.min(maxSlowMoEnd, Math.min(wStart + 4.4, ev.time + 3.2)));
      }
    }

    if (wStart < ev.time && wEnd - wStart >= 1.0) {
      slowMoWindows.push({ startTime: wStart, endTime: wEnd, event: ev });
    }
  }

  // Ensure Act 3 starts at or after the final slowmo_kill window
  const lastSlowMoEnd =
    slowMoWindows.length > 0 ? slowMoWindows[slowMoWindows.length - 1].endTime : act1End;
  const act3Start = round2(lastSlowMoEnd > rawAct3Start ? lastSlowMoEnd : rawAct3Start);

  let lastShotType: CameraShotType = shots[shots.length - 1]?.shotType ?? 'warp_arrival';
  let lastFocusId: string | undefined = shots[shots.length - 1]?.focusEntityId;
  let cycleCounter = 0;

  const isVisibleDuring = (entityId: string | undefined, sStart: number, sEnd: number): boolean => {
    if (!entityId) return false;
    const meta = metaMap.get(entityId);
    const idx = entityIndexMap.get(entityId);
    if (!meta || idx === undefined) return false;
    return isEntityAliveDuring(meta, sStart, sEnd) && !isEntityCloakedDuring(log, idx, sStart, sEnd);
  };

  const buildAct2Shot = (
    sStart: number,
    sEnd: number,
    forcedType?: CameraShotType,
  ): CameraShot => {
    const windowEvents = log.events.filter((e) => e.time >= sStart && e.time <= sEnd);
    const firingIds = new Set<string>();
    for (const ev of windowEvents) {
      if (ev.type === 'weapon_fire' && ev.actorId) {
        firingIds.add(ev.actorId);
      }
    }

    // Only frame a cloak_reveal ambush when the shot starts RIGHT AT or AFTER the reveal timestamp
    const cloakEv = log.events.find(
      (e) =>
        e.type === 'cloak_reveal' &&
        e.time >= sStart - 1.0 &&
        e.time <= sStart + 1e-6 &&
        isVisibleDuring(e.actorId, sStart, sEnd),
    );
    const hackEv = windowEvents.find(
      (e) =>
        e.type === 'hack_pulse' &&
        isVisibleDuring(e.actorId, sStart, sEnd) &&
        isVisibleDuring(e.targetId, sStart, sEnd),
    );

    const sideFlip = rng.chance(0.5) ? 1 : -1;

    // 1. High-priority tactical callout: Cloak Ambush -> visceral dogfight_chase (post-reveal!)
    if (!forcedType && cloakEv && lastShotType !== 'dogfight_chase') {
      const actor = metaMap.get(cloakEv.actorId!)!;
      const actorDir = actor.side === 'defender' ? -1 : 1;
      const frame = getEntityFrameAt(log, entityIndexMap, actor.id, (sStart + sEnd) * 0.5);
      return {
        id: nextShotId(),
        startTime: sStart,
        endTime: sEnd,
        act: 2,
        shotType: 'dogfight_chase',
        focusEntityId: actor.id,
        secondaryEntityId: isVisibleDuring(frame?.targetId ?? undefined, sStart, sEnd)
          ? frame!.targetId!
          : undefined,
        anchorPos: frame ? [frame.x, frame.y, frame.z] : cloakEv.position,
        offset: [round2(-12 * actorDir), 5, round2(15 * sideFlip)],
        endOffset: [round2(-10 * actorDir), 3, round2(-12 * sideFlip)],
        fov: 62,
        endFov: 58,
        rollDeg: round2(13 * sideFlip),
        endRollDeg: round2(-11 * sideFlip),
        shakeIntensity: 0.34,
        lookOffset: [round2(2.6 * actorDir), 0.5, 0],
        slowMoFactor: 1.0,
        caption: `Emboscada Furtiva: ${actor.blueprintName} rompe camuflaje a quemarropa`,
      };
    }

    // 2. High-priority tactical callout: Cyber Hack Pulse -> crisp whip_pan to hacked victim
    if (!forcedType && hackEv && lastShotType !== 'whip_pan') {
      const hacker = metaMap.get(hackEv.actorId!)!;
      const victim = metaMap.get(hackEv.targetId!)!;
      const whipTime = round2(sStart + (sEnd - sStart) * 0.45);
      return {
        id: nextShotId(),
        startTime: sStart,
        endTime: sEnd,
        act: 2,
        shotType: 'whip_pan',
        focusEntityId: hacker.id,
        secondaryEntityId: victim.id,
        whipToEntityId: victim.id,
        whipTime,
        anchorPos: hackEv.position,
        offset: [round2(28 * sideFlip), 12, 38],
        endOffset: [round2(20 * sideFlip), 8, 28],
        fov: 48,
        endFov: 27,
        rollDeg: round2(2 * sideFlip),
        endRollDeg: round2(-6 * sideFlip),
        shakeIntensity: 0.45,
        lookOffset: [0, 1.8, 0],
        slowMoFactor: 1.0,
        caption: `Pulso EMP: ${hacker.blueprintName} → ${victim.blueprintName}`,
      };
    }

    // 3. Purposeful alternation between macro capital majesty and tight visceral action
    const cycle: CameraShotType[] = [
      'capital_broadside',
      'dogfight_chase',
      'whip_pan',
      'over_shoulder',
    ];
    let shotType: CameraShotType = forcedType ?? cycle[cycleCounter % cycle.length];
    if (!forcedType) {
      if (shotType === lastShotType) {
        cycleCounter++;
        shotType = cycle[cycleCounter % cycle.length];
      }
      cycleCounter++;
    }

    // Try whip_pan first when selected; degrade gracefully to over_shoulder if no live firing pair
    if (shotType === 'whip_pan') {
      const pair = pickWhipPanPair(
        log,
        sStart,
        sEnd,
        windowEvents,
        metaMap,
        entityIndexMap,
        lastFocusId,
      );
      if (pair) {
        const whipTime = round2(sStart + (sEnd - sStart) * 0.45);
        const shooterScale = clamp(pair.shooter.radius / 8.5, 0.85, 1.65);
        const dx = pair.targetFrame.x - pair.shooterFrame.x;
        const dy = pair.targetFrame.y - pair.shooterFrame.y;
        const dz = pair.targetFrame.z - pair.shooterFrame.z;
        const len = Math.hypot(dx, dy, dz) || 1;
        const ux = dx / len;
        const uz = dz / len;

        return {
          id: nextShotId(),
          startTime: sStart,
          endTime: sEnd,
          act: 2,
          shotType: 'whip_pan',
          focusEntityId: pair.shooter.id,
          secondaryEntityId: pair.target.id,
          whipToEntityId: pair.target.id,
          whipTime,
          anchorPos: [pair.shooterFrame.x, pair.shooterFrame.y, pair.shooterFrame.z],
          offset: [
            round2((-uz * sideFlip * 20 - ux * 14) * shooterScale),
            round2(8 * shooterScale),
            round2((ux * sideFlip * 20 - uz * 14) * shooterScale),
          ],
          endOffset: [
            round2((-uz * sideFlip * 15 + ux * 12) * shooterScale),
            round2(6 * shooterScale),
            round2((ux * sideFlip * 15 + uz * 12) * shooterScale),
          ],
          fov: 48,
          endFov: 27,
          rollDeg: round2(2.5 * sideFlip),
          endRollDeg: round2(-6 * sideFlip),
          shakeIntensity: 0.45,
          lookOffset: [
            round2(ux * 3.2 * shooterScale),
            round2(1.0 * shooterScale),
            round2(uz * 3.2 * shooterScale),
          ],
          slowMoFactor: 1.0,
          caption: `Barrido Táctico: ${pair.shooter.blueprintName} (${weaponActionLabel(pair.weaponId)}) → ${pair.target.blueprintName}`,
        };
      }
      shotType = lastShotType === 'over_shoulder' ? 'capital_broadside' : 'over_shoulder';
    }

    if (shotType === 'capital_broadside') {
      const hero = pickHeroCapital(log, sStart, sEnd, lastFocusId, undefined, firingIds);
      if (hero) {
        const dirSign = hero.meta.side === 'defender' ? -1 : 1;
        const scale = clamp(hero.meta.radius / 8.5, 0.85, 1.75);
        const startFov = round2(rng.range(32, 35));
        const endFov = round2(rng.range(28, 31));
        const secId = isVisibleDuring(hero.frame.targetId ?? undefined, sStart, sEnd)
          ? hero.frame.targetId!
          : undefined;

        return {
          id: nextShotId(),
          startTime: sStart,
          endTime: sEnd,
          act: 2,
          shotType: 'capital_broadside',
          focusEntityId: hero.meta.id,
          secondaryEntityId: secId,
          anchorPos: [hero.frame.x, hero.frame.y, hero.frame.z],
          offset: [
            round2(34 * scale * sideFlip),
            round2(-7 * scale),
            round2(46 * scale),
          ],
          endOffset: [
            round2(24 * scale * sideFlip),
            round2(-2 * scale),
            round2(34 * scale),
          ],
          fov: startFov,
          endFov,
          rollDeg: round2(-3 * sideFlip),
          endRollDeg: round2(2.5 * sideFlip),
          shakeIntensity: 0.22,
          lookOffset: [round2(5.0 * scale * dirSign), round2(1.5 * scale), 0],
          slowMoFactor: 1.0,
          caption: `Andanada Capital: ${hero.meta.blueprintName} desata fuego pesado`,
        };
      }
    }

    if (shotType === 'over_shoulder') {
      const actor = pickOverShoulderActor(log, sStart, sEnd, lastFocusId, firingIds);
      if (actor) {
        const scale = clamp(actor.meta.radius / 5.5, 0.8, 1.8);
        const secId = isVisibleDuring(actor.frame.targetId ?? undefined, sStart, sEnd)
          ? actor.frame.targetId!
          : undefined;
        const tgtFrame = secId
          ? getEntityFrameAt(log, entityIndexMap, secId, (sStart + sEnd) * 0.5)
          : null;

        let fx = actor.meta.side === 'defender' ? -1 : 1;
        let fy = 0;
        let fz = 0;
        if (tgtFrame) {
          const dx = tgtFrame.x - actor.frame.x;
          const dy = tgtFrame.y - actor.frame.y;
          const dz = tgtFrame.z - actor.frame.z;
          const d = Math.hypot(dx, dy, dz) || 1;
          fx = dx / d;
          fy = dy / d;
          fz = dz / d;
        }
        const rx = -fz * sideFlip;
        const rz = fx * sideFlip;
        const behind = 20 * scale;
        const lateral = 9 * scale;
        const above = 7.5 * scale;

        return {
          id: nextShotId(),
          startTime: sStart,
          endTime: sEnd,
          act: 2,
          shotType: 'over_shoulder',
          focusEntityId: actor.meta.id,
          secondaryEntityId: secId,
          anchorPos: [actor.frame.x, actor.frame.y, actor.frame.z],
          offset: [
            round2(-fx * behind + rx * lateral),
            round2(above),
            round2(-fz * behind + rz * lateral),
          ],
          endOffset: [
            round2(-fx * (behind * 0.82) + rx * (lateral * 1.25)),
            round2(above * 0.78),
            round2(-fz * (behind * 0.82) + rz * (lateral * 1.25)),
          ],
          fov: 44,
          endFov: 38,
          rollDeg: round2(-2 * sideFlip),
          endRollDeg: round2(3 * sideFlip),
          shakeIntensity: 0.18,
          lookOffset: [round2(fx * 3.8 * scale), round2(fy * 1.5 * scale + 1.0), round2(fz * 3.8 * scale)],
          slowMoFactor: 1.0,
          caption: `Plano de Flanco: ${actor.meta.blueprintName} en corrida de ataque`,
        };
      }
    }

    if (shotType === 'dogfight_chase') {
      const fighter = pickDogfightActor(log, sStart, sEnd, lastFocusId);
      if (fighter) {
        const dirSign = fighter.meta.side === 'defender' ? -1 : 1;
        const startFov = round2(rng.range(60, 66));
        const endFov = round2(rng.range(58, 62));
        const secId = isVisibleDuring(fighter.frame.targetId ?? undefined, sStart, sEnd)
          ? fighter.frame.targetId!
          : undefined;

        return {
          id: nextShotId(),
          startTime: sStart,
          endTime: sEnd,
          act: 2,
          shotType: 'dogfight_chase',
          focusEntityId: fighter.meta.id,
          secondaryEntityId: secId,
          anchorPos: [fighter.frame.x, fighter.frame.y, fighter.frame.z],
          offset: [round2(-12 * dirSign), 5.5, round2(15 * sideFlip)],
          endOffset: [round2(-10 * dirSign), 3.5, round2(-13 * sideFlip)],
          fov: startFov,
          endFov,
          rollDeg: round2(12 * sideFlip),
          endRollDeg: round2(-14 * sideFlip),
          shakeIntensity: 0.32,
          lookOffset: [round2(2.6 * dirSign), 0.5, 0],
          slowMoFactor: 1.0,
          caption: `Persecución de Escuadrón: ${fighter.meta.blueprintName} entre fuego Flak`,
        };
      }
    }

    // Fallback tactical cluster tracking shot
    const cluster = computeClusterCenter(log, sStart, sEnd, windowEvents, metaMap, entityIndexMap);
    return {
      id: nextShotId(),
      startTime: sStart,
      endTime: sEnd,
      act: 2,
      shotType: 'tracking',
      focusEntityId: cluster.focusEntityId,
      secondaryEntityId: cluster.secondaryEntityId,
      anchorPos: cluster.pos,
      offset: [round2(44 * sideFlip), 26, 62],
      endOffset: [round2(34 * sideFlip), 20, 48],
      fov: 46,
      endFov: 40,
      rollDeg: round2(-2 * sideFlip),
      endRollDeg: round2(2 * sideFlip),
      shakeIntensity: 0.16,
      slowMoFactor: 1.0,
      caption: 'Barrido de Flota: Choque principal en curso',
    };
  };

  // Fill a non-slowmo Act 2 gap with energetic 2.8s .. 5.4s cuts (target ~4.0s)
  const fillAct2Gap = (gapStart: number, gapEnd: number): void => {
    const gapLen = round2(gapEnd - gapStart);
    if (gapLen <= 0.01) return;

    let numCuts: number;
    if (gapLen <= 5.4) {
      numCuts = 1;
    } else {
      numCuts = Math.max(2, Math.round(gapLen / 4.0));
      while (gapLen / numCuts > 5.4) {
        numCuts++;
      }
      while (numCuts > 1 && gapLen / numCuts < 2.8) {
        numCuts--;
      }
    }
    const segLen = gapLen / numCuts;

    for (let i = 0; i < numCuts; i++) {
      const sStart = i === 0 ? gapStart : shots[shots.length - 1].endTime;
      const sEnd = i === numCuts - 1 ? gapEnd : round2(gapStart + (i + 1) * segLen);
      if (sEnd <= sStart) continue;

      const shot = buildAct2Shot(sStart, sEnd);
      shots.push(shot);
      lastShotType = shot.shotType;
      lastFocusId = shot.focusEntityId;
    }
  };

  // Interleave Act 2 gaps and slowmo_kill shots
  let cursor = act1End;
  for (const win of slowMoWindows) {
    const gap = round2(win.startTime - cursor);
    if (gap > 0 && gap < 1.6 && shots.length > 0) {
      shots[shots.length - 1].endTime = win.startTime;
      cursor = win.startTime;
    } else if (gap >= 1.6) {
      fillAct2Gap(cursor, win.startTime);
      cursor = win.startTime;
    }

    const victimMeta = win.event.actorId ? metaMap.get(win.event.actorId) : undefined;
    const radiusScale = victimMeta ? clamp(victimMeta.radius / 9, 0.9, 1.75) : 1.15;
    const sideFlip = rng.chance(0.5) ? 1 : -1;
    const slowMoFactor = 0.3;

    shots.push({
      id: nextShotId(),
      startTime: cursor,
      endTime: win.endTime,
      act: 2,
      shotType: 'slowmo_kill',
      focusEntityId:
        victimMeta && victimMeta.spawnTime <= cursor + 1e-6 ? victimMeta.id : undefined,
      secondaryEntityId: win.event.targetId,
      anchorPos: win.event.position,
      offset: [
        round2(22 * radiusScale * sideFlip),
        round2(10 * radiusScale),
        round2(32 * radiusScale),
      ],
      endOffset: [
        round2(36 * radiusScale * sideFlip),
        round2(17 * radiusScale),
        round2(50 * radiusScale),
      ],
      fov: 36,
      endFov: 46,
      rollDeg: round2(-4 * sideFlip),
      endRollDeg: round2(6 * sideFlip),
      shakeIntensity: 0.9,
      lookOffset: [0, round2(1.5 * radiusScale), 0],
      slowMoFactor,
      caption: victimMeta
        ? `Detonación Crítica: ${victimMeta.blueprintName} destruido`
        : 'Detonación Crítica: Buque capital aniquilado',
    });

    lastShotType = 'slowmo_kill';
    lastFocusId = win.event.actorId;
    cursor = win.endTime;
  }

  // Fill remaining Act 2 gap up to act3Start
  if (act3Start - cursor >= 1.6) {
    fillAct2Gap(cursor, act3Start);
    cursor = act3Start;
  } else if (act3Start > cursor && shots.length > 0) {
    shots[shots.length - 1].endTime = act3Start;
    cursor = act3Start;
  }

  // =========================================================================
  // ACT 3: Decisive Closing Sweep & Dignified Aftermath Orbit (cursor .. duration)
  // =========================================================================
  const act3Len = round2(duration - cursor);
  const victoryName =
    log.winner === 'attacker'
      ? log.setup.attacker.playerName
      : log.winner === 'defender'
        ? log.setup.defender.playerName
        : 'Espacio en Disputa';
  const orbitSide = rng.chance(0.5) ? 1 : -1;

  if (act3Len >= 8.5) {
    const orbitStart = round2(duration - 6.0);
    const flagship = pickWinningFlagship(log, orbitStart);
    const sweepHero = pickHeroCapital(
      log,
      cursor,
      orbitStart,
      lastFocusId,
      log.winner === 'draw' ? undefined : log.winner,
    );
    const sweepScale = sweepHero ? clamp(sweepHero.meta.radius / 8.5, 0.85, 1.7) : 1.1;
    const sweepDir = sweepHero && sweepHero.meta.side === 'defender' ? -1 : 1;

    shots.push({
      id: nextShotId(),
      startTime: cursor,
      endTime: orbitStart,
      act: 3,
      shotType: sweepHero ? 'capital_broadside' : 'tracking',
      focusEntityId: sweepHero?.meta.id,
      anchorPos: sweepHero
        ? [sweepHero.frame.x, sweepHero.frame.y, sweepHero.frame.z]
        : flagship
          ? [flagship.frame.x, flagship.frame.y, flagship.frame.z]
          : [0, 0, 0],
      offset: [round2(34 * sweepScale * orbitSide), round2(12 * sweepScale), round2(48 * sweepScale)],
      endOffset: [round2(24 * sweepScale * orbitSide), round2(6 * sweepScale), round2(36 * sweepScale)],
      fov: 35,
      endFov: 30,
      rollDeg: round2(-2.5 * orbitSide),
      endRollDeg: round2(1.5 * orbitSide),
      shakeIntensity: 0.14,
      lookOffset: [round2(4.5 * sweepScale * sweepDir), 1.5, 0],
      slowMoFactor: 1.0,
      caption: `Barrido Decisivo: ${victoryName} asegura la órbita`,
    });

    shots.push({
      id: nextShotId(),
      startTime: orbitStart,
      endTime: duration,
      act: 3,
      shotType: 'aftermath_orbit',
      focusEntityId: flagship?.meta.id,
      anchorPos: flagship
        ? [flagship.frame.x, flagship.frame.y, flagship.frame.z]
        : [0, 0, 0],
      offset: [round2(52 * orbitSide), 22, 68],
      endOffset: [round2(-42 * orbitSide), 16, 74],
      fov: 44,
      endFov: 38,
      rollDeg: round2(1.5 * orbitSide),
      endRollDeg: 0,
      shakeIntensity: 0.02,
      lookOffset: [0, 2, 0],
      slowMoFactor: 1.0,
      caption: flagship
        ? `Órbita Final: ${flagship.meta.blueprintName} domina ${log.setup.planetName}`
        : `Órbita Final sobre ${log.setup.planetName}`,
    });
  } else if (act3Len > 0) {
    const flagship = pickWinningFlagship(log, cursor);
    shots.push({
      id: nextShotId(),
      startTime: cursor,
      endTime: duration,
      act: 3,
      shotType: 'aftermath_orbit',
      focusEntityId: flagship?.meta.id,
      anchorPos: flagship
        ? [flagship.frame.x, flagship.frame.y, flagship.frame.z]
        : [0, 0, 0],
      offset: [round2(52 * orbitSide), 22, 68],
      endOffset: [round2(-42 * orbitSide), 16, 74],
      fov: 44,
      endFov: 38,
      rollDeg: round2(1.5 * orbitSide),
      endRollDeg: 0,
      shakeIntensity: 0.02,
      lookOffset: [0, 2, 0],
      slowMoFactor: 1.0,
      caption: flagship
        ? `Órbita Final: ${flagship.meta.blueprintName} domina ${log.setup.planetName}`
        : `Órbita Final sobre ${log.setup.planetName}`,
    });
  } else if (shots.length > 0) {
    shots[shots.length - 1].endTime = duration;
  }

  // Final defensive contiguity normalization
  if (shots.length > 0) {
    shots[0].startTime = 0;
    for (let i = 1; i < shots.length; i++) {
      shots[i].startTime = shots[i - 1].endTime;
    }
    shots[shots.length - 1].endTime = duration;
  }

  // Final focus-liveness, spawn-order, cloak-exclusion, and lookOffset-proportion validation pass
  for (const shot of shots) {
    if (shot.lookOffset) {
      shot.lookOffset = clampLookOffset(shot.lookOffset, shot.offset, shot.endOffset, 0.24);
    }

    if (shot.shotType === 'warp_arrival') {
      continue;
    }

    if (shot.shotType === 'slowmo_kill') {
      if (shot.focusEntityId) {
        const meta = metaMap.get(shot.focusEntityId);
        if (!meta || meta.spawnTime > shot.startTime + 1e-6) {
          shot.focusEntityId = undefined;
        }
      }
      continue;
    }

    if (shot.shotType === 'aftermath_orbit') {
      if (shot.focusEntityId) {
        const meta = metaMap.get(shot.focusEntityId);
        const idx = entityIndexMap.get(shot.focusEntityId);
        const invalid =
          !meta ||
          idx === undefined ||
          meta.spawnTime > shot.startTime + 1e-6 ||
          isEntityCloakedDuring(log, idx, shot.startTime, shot.endTime);
        if (invalid) {
          const replacement = pickWinningFlagship(log, shot.startTime);
          if (replacement) {
            shot.focusEntityId = replacement.meta.id;
            shot.anchorPos = [replacement.frame.x, replacement.frame.y, replacement.frame.z];
          } else {
            shot.focusEntityId = undefined;
          }
        }
      }
      continue;
    }

    if (shot.focusEntityId) {
      const meta = metaMap.get(shot.focusEntityId);
      const idx = entityIndexMap.get(shot.focusEntityId);
      const invalid =
        !meta ||
        idx === undefined ||
        !isEntityAliveDuring(meta, shot.startTime, shot.endTime) ||
        isEntityCloakedDuring(log, idx, shot.startTime, shot.endTime);
      if (invalid) {
        const replacement =
          shot.shotType === 'dogfight_chase'
            ? pickDogfightActor(log, shot.startTime, shot.endTime, undefined)
            : shot.shotType === 'over_shoulder'
              ? pickOverShoulderActor(log, shot.startTime, shot.endTime, undefined)
              : pickHeroCapital(log, shot.startTime, shot.endTime, undefined);
        if (replacement) {
          shot.focusEntityId = replacement.meta.id;
          shot.anchorPos = [replacement.frame.x, replacement.frame.y, replacement.frame.z];
        } else {
          shot.focusEntityId = undefined;
        }
      }
    }

    if (shot.secondaryEntityId) {
      const secMeta = metaMap.get(shot.secondaryEntityId);
      const secIdx = entityIndexMap.get(shot.secondaryEntityId);
      if (
        !secMeta ||
        secIdx === undefined ||
        !isEntityAliveDuring(secMeta, shot.startTime, shot.endTime) ||
        isEntityCloakedDuring(log, secIdx, shot.startTime, shot.endTime)
      ) {
        shot.secondaryEntityId = undefined;
      }
    }

    if (shot.whipToEntityId) {
      const whipMeta = metaMap.get(shot.whipToEntityId);
      const whipIdx = entityIndexMap.get(shot.whipToEntityId);
      const wt = clamp(
        shot.whipTime ?? round2(shot.startTime + (shot.endTime - shot.startTime) * 0.45),
        round2(shot.startTime + 0.2),
        round2(shot.endTime - 0.2),
      );
      shot.whipTime = wt;
      if (
        !whipMeta ||
        whipIdx === undefined ||
        !isEntityAliveDuring(whipMeta, wt, shot.endTime) ||
        isEntityCloakedDuring(log, whipIdx, wt, shot.endTime)
      ) {
        const alivePool = findEntitiesAliveAcross(log, wt, shot.endTime, true).filter(
          (item) => item.meta.id !== shot.focusEntityId,
        );
        if (alivePool.length > 0) {
          shot.whipToEntityId = alivePool[0].meta.id;
          shot.secondaryEntityId = alivePool[0].meta.id;
        } else {
          shot.whipToEntityId = undefined;
          shot.whipTime = undefined;
        }
      }
    }
  }

  return {
    shots,
    beats,
    totalDuration: duration,
  };
}
