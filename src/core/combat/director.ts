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
} from '../types';

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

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

function computeClusterCenter(
  log: BattleLog,
  time: number,
  windowEvents: BattleEvent[],
): { pos: [number, number, number]; focusEntityId?: string; secondaryEntityId?: string } {
  // Prefer dense action around weapon_fire / flak_burst / ship_destroyed events in the segment
  const combatEvents = windowEvents.filter(
    (e) =>
      e.type === 'flak_burst' ||
      e.type === 'ship_destroyed' ||
      e.type === 'weapon_fire' ||
      e.type === 'hack_pulse',
  );
  if (combatEvents.length > 0) {
    // Score events by how many other combat events are nearby (spatial cluster density)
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
    return {
      pos: [round2(bestEv.position[0]), round2(bestEv.position[1]), round2(bestEv.position[2])],
      focusEntityId: bestEv.actorId,
      secondaryEntityId: bestEv.targetId,
    };
  }

  // Fallback to alive ship centroid at time
  const snap = findSnapshotAt(log.snapshots, time);
  const alive = findAliveEntities(log, snap);
  if (alive.length === 0) {
    return { pos: [0, 0, 0] };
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
  time: number,
  lastFocusId: string | undefined,
): { meta: BattleEntityMeta; frame: EntityFrameState } | null {
  const snap = findSnapshotAt(log.snapshots, time);
  const alive = findAliveEntities(log, snap).filter((item) => !item.meta.isDrone);
  if (alive.length === 0) return null;

  let best = alive[0];
  let bestScore = -Infinity;
  for (const item of alive) {
    let score = item.meta.cost;
    if (item.meta.hullId === 'dreadnaught') score += 300;
    else if (item.meta.hullId === 'battleship') score += 200;
    else if (item.meta.hullId === 'factory') score += 180;
    else if (item.meta.hullId === 'cruiser') score += 80;
    if (item.frame.targetId) score += 60;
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
  time: number,
  lastFocusId: string | undefined,
): { meta: BattleEntityMeta; frame: EntityFrameState } | null {
  const snap = findSnapshotAt(log.snapshots, time);
  const alive = findAliveEntities(log, snap);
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
    if (!item.meta.isDrone && item.meta.hullId === 'striker') score += 90;
    else if (!item.meta.isDrone && item.meta.hullId === 'gunship') score += 80;
    else if (item.meta.isDrone) score += 45;
    if (item.frame.targetId) score += 70;
    if (item.meta.kills > 0) score += Math.min(60, item.meta.kills * 15);
    if (item.meta.id === lastFocusId) score -= 120;
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best;
}

function pickWinningFlagship(log: BattleLog): {
  meta: BattleEntityMeta;
  frame: EntityFrameState;
} | null {
  const finalSnap = log.snapshots[log.snapshots.length - 1] ?? null;
  const alive = findAliveEntities(log, finalSnap);
  if (alive.length === 0) return null;

  const nonDrones = alive.filter((a) => !a.meta.isDrone);
  const pool = nonDrones.length > 0 ? nonDrones : alive;

  // Prefer winner's highest-value surviving ship (or MVP if alive)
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

  // 1. Warp-In beat at t = 0
  const warpEv = log.events.find((e) => e.type === 'warp_in');
  if (warpEv) {
    beats.push({
      time: round2(warpEv.time),
      label: `Warp-In over ${log.setup.planetName}`,
      severity: 'info',
      eventType: 'warp_in',
    });
  }

  // 2. Drone launch beat(s) — consolidate launches within 1.5s of each other
  const droneLaunches = log.events.filter((e) => e.type === 'drone_launch');
  if (droneLaunches.length > 0) {
    const first = droneLaunches[0];
    const totalDrones = log.summary.attacker.dronesLaunched + log.summary.defender.dronesLaunched;
    beats.push({
      time: round2(first.time),
      label:
        totalDrones > 0
          ? `Drone Swarm Launch (${totalDrones} autonomous units)`
          : 'Drone Swarm Launch',
      severity: 'tactical',
      eventType: 'drone_launch',
    });
  }

  // 3. First contact beat
  const firstContact = log.events.find((e) => e.type === 'first_contact');
  if (firstContact) {
    beats.push({
      time: round2(firstContact.time),
      label: firstContact.label ?? 'First Contact',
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
          ? `Cloak Reveal: ${actor.blueprintName} Ambush`
          : 'Cloaked Wing Revealed',
        severity: 'tactical',
        eventType: 'cloak_reveal',
      });
    }
  }

  // 4b. Capital/Heavy module destruction beats (throttled to avoid cluttering timeline)
  const modKills = log.events.filter((e) => e.type === 'module_destroyed');
  let lastModBeatTime = -999;
  for (const ev of modKills) {
    const actor = ev.actorId ? metaMap.get(ev.actorId) : undefined;
    const isHeavyOrCap =
      actor &&
      (actor.hullId === 'dreadnaught' ||
        actor.hullId === 'battleship' ||
        actor.hullId === 'factory' ||
        actor.hullId === 'cruiser');
    if (isHeavyOrCap && ev.time - lastModBeatTime >= 6.5) {
      lastModBeatTime = ev.time;
      beats.push({
        time: round2(ev.time),
        label: ev.label ?? `${actor.blueprintName}: Subsystem Destroyed`,
        severity: 'tactical',
        eventType: 'module_destroyed',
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
        ? `Capital Destroyed: ${victim.blueprintName}`
        : ev.label ?? 'Capital Ship Destroyed',
      severity: 'critical',
      eventType: 'capital_destroyed',
    });
  }

  // 6. Battle end beat
  const endEv = log.events.find((e) => e.type === 'battle_end');
  const winnerLabel =
    log.winner === 'attacker'
      ? `${log.setup.attacker.playerName} Victory`
      : log.winner === 'defender'
        ? `${log.setup.defender.playerName} Victory`
        : 'Mutual Draw';
  beats.push({
    time: round2(endEv ? endEv.time : log.duration),
    label: `Battle Concluded — ${winnerLabel}`,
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

export function generateCameraScript(log: BattleLog): CameraScript {
  const duration = round2(Math.max(0.2, log.duration));
  const rng = new Mulberry32((log.seed ^ 0x5f3759df) >>> 0);
  const beats = buildBeats(log);
  const metaMap = new Map<string, BattleEntityMeta>();
  for (const m of log.entities) {
    metaMap.set(m.id, m);
  }

  let shotSeq = 0;
  const nextShotId = (): string => `shot-${++shotSeq}`;

  // Handle ultra-short battles gracefully
  if (duration <= 4.0) {
    const flagship = pickWinningFlagship(log);
    const singleShot: CameraShot = {
      id: nextShotId(),
      startTime: 0,
      endTime: duration,
      act: 1,
      shotType: 'establishing',
      focusEntityId: flagship?.meta.id,
      anchorPos: flagship
        ? [flagship.frame.x, flagship.frame.y, flagship.frame.z]
        : [0, 0, 0],
      offset: [0, 80, 210],
      fov: 50,
      slowMoFactor: 1.0,
      caption: `Engagement at ${log.setup.planetName}`,
    };
    return { shots: [singleShot], beats, totalDuration: duration };
  }

  // Define 3-Act boundaries
  const act1End = round2(duration >= 22 ? 10.0 : clamp(duration * 0.25, 3.0, 10.0));
  const targetAct3Len = duration >= 22 ? clamp(duration * 0.14, 6.0, 9.5) : clamp(duration * 0.3, 2.5, 6.0);
  const rawAct3Start = round2(Math.max(act1End + 1.0, duration - targetAct3Len));

  const shots: CameraShot[] = [];

  // =========================================================================
  // ACT 1: Establishing Warp-In + Drone Launch Showcase (0 .. act1End)
  // =========================================================================
  const droneLaunches = log.events.filter(
    (e) => e.type === 'drone_launch' && e.time < act1End,
  );
  if (droneLaunches.length > 0 && act1End >= 6.0) {
    const firstLaunch = droneLaunches[0];
    const launchCutStart = round2(clamp(firstLaunch.time - 0.4, 2.0, act1End - 3.0));
    const launchCutEnd = round2(clamp(launchCutStart + 4.4, launchCutStart + 2.5, act1End));

    shots.push({
      id: nextShotId(),
      startTime: 0,
      endTime: launchCutStart,
      act: 1,
      shotType: 'establishing',
      anchorPos: [0, 8, 0],
      offset: [0, 95, 250],
      fov: 52,
      slowMoFactor: 1.0,
      caption: `Warp-In: ${log.setup.attacker.playerName} vs ${log.setup.defender.playerName}`,
    });

    const carrierMeta = firstLaunch.actorId ? metaMap.get(firstLaunch.actorId) : undefined;
    shots.push({
      id: nextShotId(),
      startTime: launchCutStart,
      endTime: launchCutEnd,
      act: 1,
      shotType: 'tracking',
      focusEntityId: firstLaunch.actorId,
      anchorPos: firstLaunch.position,
      offset: [36, 22, 52],
      fov: 46,
      slowMoFactor: 1.0,
      caption: carrierMeta
        ? `${carrierMeta.blueprintName} Launches Drone Swarm`
        : 'Autonomous Drone Swarm Deployed',
    });

    if (act1End - launchCutEnd >= 2.0) {
      const hero = pickHeroCapital(log, (launchCutEnd + act1End) * 0.5, firstLaunch.actorId);
      shots.push({
        id: nextShotId(),
        startTime: launchCutEnd,
        endTime: act1End,
        act: 1,
        shotType: 'hero_dreadnaught',
        focusEntityId: hero?.meta.id,
        secondaryEntityId: hero?.frame.targetId ?? undefined,
        anchorPos: hero ? [hero.frame.x, hero.frame.y, hero.frame.z] : [0, 0, 0],
        offset: [42, 22, 58],
        fov: 44,
        slowMoFactor: 1.0,
        caption: hero
          ? `${hero.meta.blueprintName} Leads the Vanguard`
          : 'Fleets Close to Firing Range',
      });
    } else {
      shots[shots.length - 1].endTime = act1End;
    }
  } else if (act1End >= 7.0) {
    const split = round2(act1End * 0.52);
    shots.push({
      id: nextShotId(),
      startTime: 0,
      endTime: split,
      act: 1,
      shotType: 'establishing',
      anchorPos: [0, 10, 0],
      offset: [0, 98, 255],
      fov: 52,
      slowMoFactor: 1.0,
      caption: `Warp-In over ${log.setup.planetName}`,
    });

    const hero = pickHeroCapital(log, (split + act1End) * 0.5, undefined);
    shots.push({
      id: nextShotId(),
      startTime: split,
      endTime: act1End,
      act: 1,
      shotType: hero ? 'hero_dreadnaught' : 'tracking',
      focusEntityId: hero?.meta.id,
      secondaryEntityId: hero?.frame.targetId ?? undefined,
      anchorPos: hero ? [hero.frame.x, hero.frame.y, hero.frame.z] : [0, 0, 0],
      offset: [40, 20, 56],
      fov: 44,
      slowMoFactor: 1.0,
      caption: hero
        ? `${hero.meta.blueprintName} Advances into Formation`
        : 'Fleets Converge on Battle Line',
    });
  } else {
    shots.push({
      id: nextShotId(),
      startTime: 0,
      endTime: act1End,
      act: 1,
      shotType: 'establishing',
      anchorPos: [0, 8, 0],
      offset: [0, 90, 240],
      fov: 52,
      slowMoFactor: 1.0,
      caption: `Warp-In over ${log.setup.planetName}`,
    });
  }

  // =========================================================================
  // ACT 2: Dynamic Combat Cuts + Dedicated Slow-Mo Capital Kill Windows
  // =========================================================================
  const capKillEvents = log.events.filter(
    (e) => e.type === 'capital_destroyed' && e.time >= act1End - 0.5 && e.time <= duration - 1.8,
  );

  // Reserve non-overlapping ~2.8s slowmo_kill windows around each capital_destroyed event
  const slowMoWindows: ReservedWindow[] = [];
  const maxSlowMoEnd = round2(duration - 1.2);

  for (const ev of capKillEvents) {
    let wStart = round2(clamp(ev.time - 1.2, act1End, maxSlowMoEnd - 1.2));
    let wEnd = round2(clamp(ev.time + 1.6, wStart + 1.2, maxSlowMoEnd));

    if (slowMoWindows.length > 0) {
      const prev = slowMoWindows[slowMoWindows.length - 1];
      if (wStart < prev.endTime) {
        // Trim cleanly at midpoint if two capitals explode almost simultaneously
        if (ev.time - prev.event.time < 1.2) {
          prev.endTime = round2(Math.min(maxSlowMoEnd, Math.max(prev.endTime, wEnd)));
          continue;
        }
        const mid = round2((prev.event.time + ev.time) * 0.5);
        prev.endTime = round2(clamp(mid, prev.startTime + 1.0, wEnd - 1.0));
        wStart = prev.endTime;
        wEnd = round2(Math.max(wStart + 1.4, wEnd));
        wEnd = Math.min(wEnd, maxSlowMoEnd);
      }
    }

    if (wEnd - wStart >= 1.0) {
      slowMoWindows.push({ startTime: wStart, endTime: wEnd, event: ev });
    }
  }

  // Ensure Act 3 starts at or after the final slowmo_kill window
  const lastSlowMoEnd =
    slowMoWindows.length > 0 ? slowMoWindows[slowMoWindows.length - 1].endTime : act1End;
  const act3Start = round2(
    lastSlowMoEnd > rawAct3Start ? Math.min(lastSlowMoEnd, duration - 2.0) : rawAct3Start,
  );

  // Helper to fill a non-slowmo Act 2 gap with 4–8s dynamic cuts
  let lastShotType: CameraShotType = shots[shots.length - 1]?.shotType ?? 'establishing';
  let lastFocusId: string | undefined = shots[shots.length - 1]?.focusEntityId;
  let cycleCounter = 0;

  const fillAct2Gap = (gapStart: number, gapEnd: number): void => {
    const gapLen = round2(gapEnd - gapStart);
    if (gapLen <= 0.01) return;

    // Split into 4–8s segments (target ~5.8s)
    const numCuts = Math.max(1, Math.round(gapLen / 5.8));
    const segLen = gapLen / numCuts;

    for (let i = 0; i < numCuts; i++) {
      const sStart = i === 0 ? gapStart : shots[shots.length - 1].endTime;
      const sEnd = i === numCuts - 1 ? gapEnd : round2(gapStart + (i + 1) * segLen);
      if (sEnd <= sStart) continue;

      const midTime = (sStart + sEnd) * 0.5;
      const windowEvents = log.events.filter((e) => e.time >= sStart && e.time <= sEnd);

      // Check for high-priority tactical events inside this window
      const cloakEv = windowEvents.find((e) => e.type === 'cloak_reveal');
      const hackEv = windowEvents.find((e) => e.type === 'hack_pulse');

      const sideFlip = rng.chance(0.5) ? 1 : -1;
      let shotType: CameraShotType;
      let focusEntityId: string | undefined;
      let secondaryEntityId: string | undefined;
      let anchorPos: [number, number, number];
      let offset: [number, number, number];
      let fov: number;
      let caption: string;

      if (cloakEv && lastShotType !== 'dogfight_chase') {
        const actor = cloakEv.actorId ? metaMap.get(cloakEv.actorId) : undefined;
        shotType = 'dogfight_chase';
        focusEntityId = cloakEv.actorId;
        anchorPos = cloakEv.position;
        offset = [14 * sideFlip, 9, 22];
        fov = 50;
        caption = actor
          ? `Cloak Ambush: ${actor.blueprintName} Breaks Stealth`
          : 'Cloaked Wing Decloaks at Point Blank';
      } else if (hackEv && lastShotType !== 'tracking') {
        const tgt = hackEv.targetId ? metaMap.get(hackEv.targetId) : undefined;
        shotType = 'tracking';
        focusEntityId = hackEv.targetId ?? hackEv.actorId;
        secondaryEntityId = hackEv.actorId;
        anchorPos = hackEv.targetPosition ?? hackEv.position;
        offset = [34 * sideFlip, 20, 48];
        fov = 45;
        caption = tgt
          ? `EMP Cyber-Hack Disrupts ${tgt.blueprintName}`
          : 'Cyber-Warfare Pulse Deployed';
      } else {
        // Cycle cleanly across hero_dreadnaught, dogfight_chase, and tracking
        const candidates: CameraShotType[] = [
          'hero_dreadnaught',
          'dogfight_chase',
          'tracking',
        ];
        shotType = candidates[cycleCounter % candidates.length];
        if (shotType === lastShotType) {
          cycleCounter++;
          shotType = candidates[cycleCounter % candidates.length];
        }
        cycleCounter++;

        if (shotType === 'hero_dreadnaught') {
          const hero = pickHeroCapital(log, midTime, lastFocusId);
          focusEntityId = hero?.meta.id;
          secondaryEntityId = hero?.frame.targetId ?? undefined;
          anchorPos = hero ? [hero.frame.x, hero.frame.y, hero.frame.z] : [0, 0, 0];
          const scale = hero ? clamp(hero.meta.radius / 8, 0.85, 1.8) : 1.0;
          offset = [round2(38 * scale * sideFlip), round2(18 * scale), round2(52 * scale)];
          fov = 42;
          caption = hero
            ? `${hero.meta.blueprintName} Broadside Exchange`
            : 'Capital Line Engagement';
        } else if (shotType === 'dogfight_chase') {
          const fighter = pickDogfightActor(log, midTime, lastFocusId);
          focusEntityId = fighter?.meta.id;
          secondaryEntityId = fighter?.frame.targetId ?? undefined;
          anchorPos = fighter ? [fighter.frame.x, fighter.frame.y, fighter.frame.z] : [0, 0, 0];
          offset = [14 * sideFlip, 8, 22];
          fov = 52;
          caption = fighter
            ? `Close-Quarters Dogfight: ${fighter.meta.blueprintName}`
            : 'Interceptor Furball in Progress';
        } else {
          const cluster = computeClusterCenter(log, midTime, windowEvents);
          focusEntityId = cluster.focusEntityId;
          secondaryEntityId = cluster.secondaryEntityId;
          anchorPos = cluster.pos;
          offset = [48 * sideFlip, 32, 72];
          fov = 46;
          caption = 'Tactical Overview: Main Combat Cluster';
        }
      }

      shots.push({
        id: nextShotId(),
        startTime: sStart,
        endTime: sEnd,
        act: 2,
        shotType,
        focusEntityId,
        secondaryEntityId,
        anchorPos,
        offset,
        fov,
        slowMoFactor: 1.0,
        caption,
      });

      lastShotType = shotType;
      lastFocusId = focusEntityId;
    }
  };

  // Interleave Act 2 gaps and slowmo_kill shots
  let cursor = act1End;
  for (const win of slowMoWindows) {
    // Absorb tiny < 1.5s slivers into the previous shot or slowmo window to avoid flicker cuts
    const gap = round2(win.startTime - cursor);
    if (gap > 0 && gap < 1.5 && shots.length > 0) {
      shots[shots.length - 1].endTime = win.startTime;
      cursor = win.startTime;
    } else if (gap >= 1.5) {
      fillAct2Gap(cursor, win.startTime);
      cursor = win.startTime;
    }

    const victimMeta = win.event.actorId ? metaMap.get(win.event.actorId) : undefined;
    const radiusScale = victimMeta ? clamp(victimMeta.radius / 9, 0.9, 1.7) : 1.1;
    const sideFlip = rng.chance(0.5) ? 1 : -1;

    shots.push({
      id: nextShotId(),
      startTime: cursor,
      endTime: win.endTime,
      act: 2,
      shotType: 'slowmo_kill',
      focusEntityId: win.event.actorId,
      secondaryEntityId: win.event.targetId,
      anchorPos: win.event.position,
      offset: [
        round2(26 * radiusScale * sideFlip),
        round2(14 * radiusScale),
        round2(38 * radiusScale),
      ],
      fov: 40,
      slowMoFactor: 0.35,
      caption: victimMeta
        ? `Critical Kill: ${victimMeta.blueprintName} Detonates`
        : 'Capital Ship Catastrophic Kill',
    });

    lastShotType = 'slowmo_kill';
    lastFocusId = win.event.actorId;
    cursor = win.endTime;
  }

  // Fill remaining Act 2 gap up to act3Start
  if (act3Start - cursor >= 1.5) {
    fillAct2Gap(cursor, act3Start);
    cursor = act3Start;
  } else if (act3Start > cursor && shots.length > 0) {
    shots[shots.length - 1].endTime = act3Start;
    cursor = act3Start;
  }

  // =========================================================================
  // ACT 3: Decisive Rout & Aftermath Orbit (cursor .. duration)
  // =========================================================================
  const act3Len = round2(duration - cursor);
  const flagship = pickWinningFlagship(log);
  const victoryName =
    log.winner === 'attacker'
      ? log.setup.attacker.playerName
      : log.winner === 'defender'
        ? log.setup.defender.playerName
        : 'Contested Space';

  if (act3Len >= 8.5) {
    // Brief decisive rout tracking shot followed by 6s aftermath_orbit
    const orbitStart = round2(duration - 6.0);
    const routCluster = computeClusterCenter(
      log,
      (cursor + orbitStart) * 0.5,
      log.events.filter((e) => e.time >= cursor && e.time <= orbitStart),
    );
    shots.push({
      id: nextShotId(),
      startTime: cursor,
      endTime: orbitStart,
      act: 3,
      shotType: 'tracking',
      focusEntityId: routCluster.focusEntityId ?? flagship?.meta.id,
      anchorPos: routCluster.pos,
      offset: [44, 28, 66],
      fov: 46,
      slowMoFactor: 1.0,
      caption: `Decisive Rout — ${victoryName} Breaks the Line`,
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
      offset: [48, 26, 74],
      fov: 44,
      slowMoFactor: 1.0,
      caption: flagship
        ? `Aftermath: ${flagship.meta.blueprintName} Holds ${log.setup.planetName}`
        : `Aftermath over ${log.setup.planetName}`,
    });
  } else if (act3Len > 0) {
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
      offset: [48, 26, 74],
      fov: 44,
      slowMoFactor: 1.0,
      caption: flagship
        ? `Aftermath: ${flagship.meta.blueprintName} Holds ${log.setup.planetName}`
        : `Aftermath over ${log.setup.planetName}`,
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

  return {
    shots,
    beats,
    totalDuration: duration,
  };
}
