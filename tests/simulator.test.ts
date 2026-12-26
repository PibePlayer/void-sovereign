import { describe, expect, it } from 'vitest';
import { simulateBattle, MAX_BATTLE_DURATION, SIM_TICK_DT, SIM_TICK_RATE } from '../src/core/combat/simulator';
import { computeBlueprintCost, FACTIONS, HULLS } from '../src/core/data/catalog';
import { SKIRMISH_PRESETS } from '../src/core/data/presets';
import { BattleSetup, FactionId, HullId, ShipBlueprint, SpecialId, WeaponId } from '../src/core/types';

function makeBp(
  id: string,
  name: string,
  factionId: FactionId,
  hullId: HullId,
  weaponId: WeaponId,
  specialId: SpecialId = 'none',
): ShipBlueprint {
  return {
    id,
    name,
    factionId,
    hullId,
    weaponId,
    specialId,
    totalCost: computeBlueprintCost(hullId, weaponId, specialId),
  };
}

describe('simulateBattle — determinism, invariants, pacing, and hard counters', () => {
  it('is 100% deterministic for identical seeds and varies across different seeds', () => {
    const setup = SKIRMISH_PRESETS[0].setup;
    const logA = simulateBattle(setup);
    const logB = simulateBattle(setup);
    expect(logA).toEqual(logB);

    const logOtherSeed = simulateBattle({ ...setup, seed: setup.seed + 999 });
    expect(logOtherSeed.snapshots[0].entities[0].z).not.toEqual(
      logA.snapshots[0].entities[0].z,
    );
  });

  it('spawns fleets on opposite X sides within arena bounds with normalized quaternions and class depth ordering', () => {
    const setup = SKIRMISH_PRESETS[1].setup; // Ironclad (artillery, dreadnaught, battleship, gunship) vs Vaelori (dreadnaught, battleship, striker)
    const log = simulateBattle(setup);
    const snap0 = log.snapshots[0];

    expect(snap0.time).toBe(0);
    expect(snap0.entities.length).toBe(log.entities.length);

    let atkArtilleryAvgX = 0;
    let atkArtilleryCount = 0;
    let atkGunshipAvgX = 0;
    let atkGunshipCount = 0;

    for (let i = 0; i < log.entities.length; i++) {
      const meta = log.entities[i];
      const frame = snap0.entities[i];
      expect(frame.entityIndex).toBe(i);

      if (meta.isDrone) continue;

      if (meta.side === 'attacker') {
        expect(frame.x).toBeGreaterThanOrEqual(-220.01);
        expect(frame.x).toBeLessThanOrEqual(-139.99);
        if (meta.hullId === 'artillery') {
          atkArtilleryAvgX += frame.x;
          atkArtilleryCount++;
        } else if (meta.hullId === 'gunship') {
          atkGunshipAvgX += frame.x;
          atkGunshipCount++;
        }
      } else {
        expect(frame.x).toBeGreaterThanOrEqual(139.99);
        expect(frame.x).toBeLessThanOrEqual(220.01);
      }

      expect(frame.y).toBeGreaterThanOrEqual(-45.01);
      expect(frame.y).toBeLessThanOrEqual(45.01);
      expect(frame.z).toBeGreaterThanOrEqual(-95.01);
      expect(frame.z).toBeLessThanOrEqual(95.01);

      const qNorm = Math.hypot(frame.qx, frame.qy, frame.qz, frame.qw);
      expect(qNorm).toBeCloseTo(1, 2);
    }

    // Rear artillery must spawn further back (more negative X) than vanguard gunships
    expect(atkArtilleryAvgX / atkArtilleryCount).toBeLessThan(atkGunshipAvgX / atkGunshipCount);
  });

  it('maintains O(1) snapshot entity ordering, tickRate=5, metadata accuracy, and survivingStacks', () => {
    const log = simulateBattle(SKIRMISH_PRESETS[0].setup);

    expect(log.tickRate).toBe(SIM_TICK_RATE);
    expect(log.duration).toBeGreaterThan(20);
    expect(log.duration).toBeLessThanOrEqual(MAX_BATTLE_DURATION);
    expect(log.snapshots[log.snapshots.length - 1].time).toBe(log.duration);

    for (let s = 0; s < log.snapshots.length; s++) {
      const snap = log.snapshots[s];
      expect(snap.entities.length).toBe(log.entities.length);
      if (s > 0) {
        expect(snap.time - log.snapshots[s - 1].time).toBeCloseTo(SIM_TICK_DT, 2);
      }
      for (let i = 0; i < snap.entities.length; i++) {
        expect(snap.entities[i].entityIndex).toBe(i);
      }
    }

    // Dead ships must record killer metadata
    const deadShips = log.entities.filter((e) => e.deathTime !== null);
    expect(deadShips.length).toBeGreaterThan(0);
    for (const dead of deadShips) {
      expect(dead.killedById).toBeTruthy();
      expect(dead.killedByName).toBeTruthy();
      expect(dead.deathReason).toBeTruthy();
      expect(dead.deathTime!).toBeGreaterThanOrEqual(dead.spawnTime);
    }

    // Surviving stacks must only contain non-drone blueprints matching final alive non-drone counts
    const finalSnap = log.snapshots[log.snapshots.length - 1];
    for (const side of ['attacker', 'defender'] as const) {
      const aliveNonDrones = log.entities.filter(
        (m, idx) => m.side === side && !m.isDrone && finalSnap.entities[idx].alive,
      );
      const stackSum = log.summary[side].survivingStacks.reduce((acc, st) => acc + st.count, 0);
      expect(stackSum).toBe(aliveNonDrones.length);
      for (const st of log.summary[side].survivingStacks) {
        expect(st.blueprintId.endsWith('-drone')).toBe(false);
      }
    }

    expect(log.summary.mvpEntityId).toBeTruthy();
    expect(log.summary.mvpName).toBeTruthy();
    expect(log.summary.mvpDamage).toBeGreaterThan(0);
  });

  it('calibrates pacing so all 3 official skirmish presets last 35–105 seconds (target 45–90s)', () => {
    for (const preset of SKIRMISH_PRESETS) {
      const log = simulateBattle(preset.setup);
      expect(log.duration).toBeGreaterThanOrEqual(35);
      expect(log.duration).toBeLessThanOrEqual(MAX_BATTLE_DURATION);
      expect(['attacker', 'defender', 'draw']).toContain(log.winner);
    }
  });

  it('launches drones from Klyx factories and condenses >380 drones into squadrons while reporting true logical counts', () => {
    // Part A: Single factory -> uncondensed (138 individual drones)
    const singleFactorySetup: BattleSetup = {
      id: 'test-single-factory',
      seed: 1001,
      planetName: 'Hive Test',
      planetColor: '#14b8a6',
      nebulaSeed: 1,
      attacker: {
        side: 'attacker',
        playerName: 'Klyx',
        factionId: 'klyx',
        blueprints: [makeBp('k-fac', 'Broodmother', 'klyx', 'factory', 'drone_bay')],
        stacks: [{ blueprintId: 'k-fac', count: 1 }],
      },
      defender: {
        side: 'defender',
        playerName: 'Ironclad',
        factionId: 'ironclad',
        blueprints: [makeBp('i-cr', 'Cruiser', 'ironclad', 'cruiser', 'plasma_cannon')],
        stacks: [{ blueprintId: 'i-cr', count: 2 }],
      },
    };
    const singleLog = simulateBattle(singleFactorySetup);
    const expectedSingleDrones = Math.round(
      HULLS.factory.droneCapacity * FACTIONS.klyx.droneSwarmMultiplier,
    );
    expect(expectedSingleDrones).toBe(138);
    expect(singleLog.summary.attacker.dronesLaunched).toBe(expectedSingleDrones);
    expect(singleLog.summary.attacker.initialShips).toBe(1 + expectedSingleDrones);

    const singleDroneEntities = singleLog.entities.filter(
      (e) => e.side === 'attacker' && e.isDrone,
    );
    expect(singleDroneEntities.length).toBe(expectedSingleDrones);
    expect(singleDroneEntities.every((d) => d.squadronSize === 1)).toBe(true);
    expect(singleDroneEntities.every((d) => d.spawnTime >= 1.5 && d.spawnTime <= 3.5)).toBe(true);
    expect(singleLog.events.some((e) => e.type === 'drone_launch')).toBe(true);

    // Part B: Mega-Swarm (7 Klyx factories -> 966 raw drones > 380 cap)
    const megaLog = simulateBattle(SKIRMISH_PRESETS[2].setup);
    const megaDroneEntities = megaLog.entities.filter(
      (e) => e.side === 'defender' && e.isDrone,
    );
    expect(megaDroneEntities.length).toBeLessThanOrEqual(380);
    expect(megaDroneEntities.some((d) => d.squadronSize > 1)).toBe(true);

    const expectedMegaDrones = 7 * expectedSingleDrones; // 966
    const sumSquadronSizes = megaDroneEntities.reduce((acc, d) => acc + d.squadronSize, 0);
    expect(sumSquadronSizes).toBe(expectedMegaDrones);
    expect(megaLog.summary.defender.dronesLaunched).toBe(expectedMegaDrones);
    // 7 factories + 35 strikers + 966 drones = 1008 logical units
    expect(megaLog.summary.defender.initialShips).toBe(7 + 35 + expectedMegaDrones);

    // Verify squadron maxHp scaled proportionally to squadronSize
    const singleDroneHp = singleDroneEntities[0].maxHp;
    const sampleSquad = megaDroneEntities.find((d) => d.squadronSize > 1)!;
    expect(sampleSquad.maxHp).toBeCloseTo(singleDroneHp * sampleSquad.squadronSize, 1);
  });

  it('Hard Counter: Flak Gunships crush Klyx Drone Factories', () => {
    const setup: BattleSetup = {
      id: 'hc-flak-vs-drones',
      seed: 4242,
      planetName: 'Flak Crucible',
      planetColor: '#d97724',
      nebulaSeed: 42,
      attacker: {
        side: 'attacker',
        playerName: 'Flak Escort Wing',
        factionId: 'ironclad',
        blueprints: [makeBp('i-flak', 'Hurricane Flak', 'ironclad', 'gunship', 'flak_battery', 'point_defense')],
        stacks: [{ blueprintId: 'i-flak', count: 10 }],
      },
      defender: {
        side: 'defender',
        playerName: 'Klyx Hive',
        factionId: 'klyx',
        blueprints: [makeBp('k-fac', 'Hive Broodmother', 'klyx', 'factory', 'drone_bay')],
        stacks: [{ blueprintId: 'k-fac', count: 2 }],
      },
    };
    const log = simulateBattle(setup);
    expect(log.winner).toBe('attacker');
    expect(log.events.some((e) => e.type === 'flak_burst')).toBe(true);
    expect(log.summary.attacker.survivingShips).toBeGreaterThanOrEqual(5);
  });

  it('Hard Counter: Dispersion Matrix neutralizes Heavy Torpedoes but takes heavy cumulative damage from Pulse Lasers', () => {
    // 2 Dispersion Dreadnaughts vs 4 Heavy Torpedo Battleships
    const vsTorpedo: BattleSetup = {
      id: 'hc-disp-vs-torp',
      seed: 7001,
      planetName: 'Dispersion Arena',
      planetColor: '#38bdf8',
      nebulaSeed: 7,
      attacker: {
        side: 'attacker',
        playerName: 'Dispersion Guard',
        factionId: 'vaelori',
        blueprints: [
          makeBp('v-dread', 'Aegis Bastion', 'vaelori', 'dreadnaught', 'plasma_cannon', 'dispersion_matrix'),
        ],
        stacks: [{ blueprintId: 'v-dread', count: 2 }],
      },
      defender: {
        side: 'defender',
        playerName: 'Torpedo Armada',
        factionId: 'ironclad',
        blueprints: [
          makeBp('i-bb-torp', 'Torpedo BB', 'ironclad', 'battleship', 'heavy_torpedo', 'none'),
        ],
        stacks: [{ blueprintId: 'i-bb-torp', count: 4 }],
      },
    };

    // Same 2 Dispersion Dreadnaughts vs equal-cost Swarm of Pulse Laser Cruisers/Strikers
    const vsPulse: BattleSetup = {
      id: 'hc-disp-vs-pulse',
      seed: 7001,
      planetName: 'Dispersion Arena',
      planetColor: '#38bdf8',
      nebulaSeed: 7,
      attacker: vsTorpedo.attacker,
      defender: {
        side: 'defender',
        playerName: 'Rapid Pulse Fleet',
        factionId: 'vaelori',
        blueprints: [
          makeBp('v-cr-pulse', 'Rapid Cruiser', 'vaelori', 'cruiser', 'pulse_laser', 'none'),
          makeBp('v-st-pulse', 'Rapid Striker', 'vaelori', 'striker', 'pulse_laser', 'none'),
        ],
        stacks: [
          { blueprintId: 'v-cr-pulse', count: 6 },
          { blueprintId: 'v-st-pulse', count: 20 },
        ],
      },
    };

    const torpLog = simulateBattle(vsTorpedo);
    const pulseLog = simulateBattle(vsPulse);

    // Dispersion Dreadnaughts should crush Heavy Torpedo Battleships with high surviving value
    expect(torpLog.winner).toBe('attacker');
    expect(torpLog.summary.attacker.survivingShips).toBe(2);

    // Rapid Pulse Lasers bypass the per-hit cap and inflict far more total damage than Heavy Torpedoes
    expect(pulseLog.summary.defender.damageDealt).toBeGreaterThan(
      torpLog.summary.defender.damageDealt * 1.4,
    );
  });

  it('Hard Counter: Cloaked Strikers close safely and shred isolated Rail Artillery', () => {
    const setup: BattleSetup = {
      id: 'hc-cloak-vs-artillery',
      seed: 31337,
      planetName: 'Shadow Nebula',
      planetColor: '#818cf8',
      nebulaSeed: 31,
      attacker: {
        side: 'attacker',
        playerName: 'Shadow Wing',
        factionId: 'vaelori',
        blueprints: [
          makeBp('v-cloak', 'Phantom Striker', 'vaelori', 'striker', 'pulse_laser', 'cloaking_device'),
        ],
        stacks: [{ blueprintId: 'v-cloak', count: 16 }],
      },
      defender: {
        side: 'defender',
        playerName: 'Siege Battery',
        factionId: 'ironclad',
        blueprints: [
          makeBp('i-art', 'Longbow Siege', 'ironclad', 'artillery', 'rail_artillery', 'none'),
        ],
        stacks: [{ blueprintId: 'i-art', count: 5 }],
      },
    };

    const log = simulateBattle(setup);
    expect(log.winner).toBe('attacker');
    expect(log.snapshots[0].entities[0].cloaked).toBe(true);
    expect(log.events.some((e) => e.type === 'cloak_reveal')).toBe(true);
    expect(log.summary.attacker.survivingShips).toBeGreaterThanOrEqual(8);
  });

  it('models Cyber Hack Suite EMP pulses and Reactive Armor bonus durability', () => {
    const setup: BattleSetup = {
      id: 'hc-hack-reactive',
      seed: 8888,
      planetName: 'Cyber Rift',
      planetColor: '#2dd4bf',
      nebulaSeed: 88,
      attacker: {
        side: 'attacker',
        playerName: 'Klyx Hackers',
        factionId: 'klyx',
        blueprints: [
          makeBp('k-hack', 'Synapse Hacker', 'klyx', 'cruiser', 'disruptor_arc', 'hack_suite'),
        ],
        stacks: [{ blueprintId: 'k-hack', count: 4 }],
      },
      defender: {
        side: 'defender',
        playerName: 'Ironclad Armor',
        factionId: 'ironclad',
        blueprints: [
          makeBp('i-arm', 'Armored Cruiser', 'ironclad', 'cruiser', 'pulse_laser', 'reactive_armor'),
        ],
        stacks: [{ blueprintId: 'i-arm', count: 4 }],
      },
    };

    const log = simulateBattle(setup);
    expect(log.events.some((e) => e.type === 'hack_pulse')).toBe(true);

    // Verify at least one snapshot records hacked=true on a defender
    const hadHackedSnapshot = log.snapshots.some((snap) =>
      snap.entities.some((f, idx) => log.entities[idx].side === 'defender' && f.hacked),
    );
    expect(hadHackedSnapshot).toBe(true);

    // Verify Reactive Armor HP boost (+42% on top of Ironclad 1.2x)
    const expectedHp = Math.round(HULLS.cruiser.baseHp * FACTIONS.ironclad.hpMultiplier * 1.42 * 100) / 100;
    const defMeta = log.entities.find((e) => e.side === 'defender')!;
    expect(defMeta.maxHp).toBeCloseTo(expectedHp, 1);
  });

  it('Hard Counter: Point Defense significantly mitigates incoming Heavy Torpedo volleys', () => {
    const torpSpec = {
      side: 'defender' as const,
      playerName: 'Torpedo Cruisers',
      factionId: 'ironclad' as const,
      blueprints: [makeBp('i-torp-cr', 'Torp Cruiser', 'ironclad', 'cruiser', 'heavy_torpedo', 'none')],
      stacks: [{ blueprintId: 'i-torp-cr', count: 5 }],
    };

    const withPd = simulateBattle({
      id: 'hc-pd-on',
      seed: 5150,
      planetName: 'PD Range',
      planetColor: '#f59e0b',
      nebulaSeed: 51,
      attacker: {
        side: 'attacker',
        playerName: 'PD Fleet',
        factionId: 'vaelori',
        blueprints: [makeBp('v-cr-pd', 'PD Cruiser', 'vaelori', 'cruiser', 'beam_lance', 'point_defense')],
        stacks: [{ blueprintId: 'v-cr-pd', count: 5 }],
      },
      defender: torpSpec,
    });

    const withoutPd = simulateBattle({
      id: 'hc-pd-off',
      seed: 5150,
      planetName: 'PD Range',
      planetColor: '#f59e0b',
      nebulaSeed: 51,
      attacker: {
        side: 'attacker',
        playerName: 'No-PD Fleet',
        factionId: 'vaelori',
        blueprints: [makeBp('v-cr-none', 'Std Cruiser', 'vaelori', 'cruiser', 'beam_lance', 'none')],
        stacks: [{ blueprintId: 'v-cr-none', count: 5 }],
      },
      defender: torpSpec,
    });

    expect(withPd.winner).toBe('attacker');
    expect(withPd.summary.attacker.survivingShips).toBeGreaterThan(
      withoutPd.summary.attacker.survivingShips,
    );
    const withPdIncomingDps = withPd.summary.defender.damageDealt / Math.max(1, withPd.duration);
    const withoutPdIncomingDps =
      withoutPd.summary.defender.damageDealt / Math.max(1, withoutPd.duration);
    expect(withPdIncomingDps).toBeLessThan(withoutPdIncomingDps * 0.78);
  });

  it('handles degenerate empty fleet gracefully without throwing', () => {
    const emptySetup: BattleSetup = {
      id: 'test-empty',
      seed: 1,
      planetName: 'Void',
      planetColor: '#000000',
      nebulaSeed: 1,
      attacker: {
        side: 'attacker',
        playerName: 'Ghost',
        factionId: 'vaelori',
        blueprints: [],
        stacks: [],
      },
      defender: {
        side: 'defender',
        playerName: 'Lone Guard',
        factionId: 'ironclad',
        blueprints: [makeBp('i-st', 'Scout', 'ironclad', 'striker', 'pulse_laser')],
        stacks: [{ blueprintId: 'i-st', count: 1 }],
      },
    };
    const log = simulateBattle(emptySetup);
    expect(log.winner).toBe('defender');
    expect(log.snapshots.length).toBeGreaterThanOrEqual(2);
    expect(log.summary.defender.survivingShips).toBe(1);
  });

  it('staggers FTL warp-in waves by hull class (0.15..2.6s) with distinct warp_in events and forward vectors', () => {
    const log = simulateBattle(SKIRMISH_PRESETS[0].setup); // Vaelori vs Klyx (strikers, gunships, cruisers, battleships, factories, dreadnaughts)

    const nonDrones = log.entities.filter((e) => !e.isDrone);
    const vanguard = nonDrones.filter((e) => e.hullId === 'striker' || e.hullId === 'gunship');
    const lineShips = nonDrones.filter((e) => e.hullId === 'cruiser' || e.hullId === 'artillery');
    const capitals = nonDrones.filter(
      (e) => e.hullId === 'battleship' || e.hullId === 'factory' || e.hullId === 'dreadnaught',
    );

    expect(vanguard.length).toBeGreaterThan(0);
    expect(lineShips.length).toBeGreaterThan(0);
    expect(capitals.length).toBeGreaterThan(0);

    for (const s of vanguard) {
      expect(s.spawnTime).toBeGreaterThanOrEqual(0.15);
      expect(s.spawnTime).toBeLessThanOrEqual(0.95);
    }
    for (const s of lineShips) {
      expect(s.spawnTime).toBeGreaterThanOrEqual(0.8);
      expect(s.spawnTime).toBeLessThanOrEqual(1.65);
    }
    for (const s of capitals) {
      expect(s.spawnTime).toBeGreaterThanOrEqual(1.4);
      expect(s.spawnTime).toBeLessThanOrEqual(2.65);
    }

    const warpEvents = log.events.filter((e) => e.type === 'warp_in');
    expect(warpEvents.length).toBeGreaterThanOrEqual(10);
    const uniqueWarpTimes = new Set(warpEvents.map((e) => e.time));
    expect(uniqueWarpTimes.size).toBeGreaterThanOrEqual(5);

    for (const ev of warpEvents) {
      expect(ev.time).toBeGreaterThanOrEqual(0.15);
      expect(ev.time).toBeLessThanOrEqual(2.8);
      expect(ev.targetPosition).toBeDefined();
      // Attacker forward vector points +X; defender points -X
      if (ev.side === 'attacker') {
        expect(ev.targetPosition![0]).toBeGreaterThan(ev.position[0]);
      } else {
        expect(ev.targetPosition![0]).toBeLessThan(ev.position[0]);
      }
    }
  });

  it('computes true 3D banking & roll quaternions for fighters/drones, crippled capital listing, and vertical 3D attack passes', () => {
    const log = simulateBattle(SKIRMISH_PRESETS[0].setup);

    // Helper: compute roll angle (radians) from unit quaternion (local +Z forward, +Y up)
    const extractRollDeg = (qx: number, qy: number, qz: number, qw: number): number => {
      // Local forward = q * (0,0,1)
      const fx = 2 * (qx * qz + qw * qy);
      const fy = 2 * (qy * qz - qw * qx);
      const fz = 1 - 2 * (qx * qx + qy * qy);
      // Local up = q * (0,1,0)
      const ux = 2 * (qx * qy - qw * qz);
      const uy = 1 - 2 * (qx * qx + qz * qz);
      const uz = 2 * (qy * qz + qw * qx);
      // Zero-roll right = normalize(worldUp x forward)
      let rx = fz;
      let ry = 0;
      let rz = -fx;
      const rLen = Math.hypot(rx, ry, rz);
      if (rLen < 1e-4) return 0;
      rx /= rLen;
      rz /= rLen;
      // Zero-roll up = forward x right
      const zux = fy * rz - fz * ry;
      const zuy = fz * rx - fx * rz;
      const zuz = fx * ry - fy * rx;
      const sinR = -(ux * rx + uy * ry + uz * rz);
      const cosR = ux * zux + uy * zuy + uz * zuz;
      return Math.abs((Math.atan2(sinR, cosR) * 180) / Math.PI);
    };

    let maxStrikerRollDeg = 0;
    let maxGunshipRollDeg = 0;
    let maxCrippledCapitalRollDeg = 0;
    let minAgileY = Infinity;
    let maxAgileY = -Infinity;

    for (const snap of log.snapshots) {
      for (let i = 0; i < snap.entities.length; i++) {
        const f = snap.entities[i];
        if (!f.alive) continue;
        const m = log.entities[i];
        const rollDeg = extractRollDeg(f.qx, f.qy, f.qz, f.qw);

        if (!m.isDrone && m.hullId === 'striker') {
          if (rollDeg > maxStrikerRollDeg) maxStrikerRollDeg = rollDeg;
          if (f.y < minAgileY) minAgileY = f.y;
          if (f.y > maxAgileY) maxAgileY = f.y;
        } else if (!m.isDrone && m.hullId === 'gunship') {
          if (rollDeg > maxGunshipRollDeg) maxGunshipRollDeg = rollDeg;
        } else if (m.isDrone) {
          if (f.y < minAgileY) minAgileY = f.y;
          if (f.y > maxAgileY) maxAgileY = f.y;
        } else if (
          m.hullId === 'cruiser' ||
          m.hullId === 'battleship' ||
          m.hullId === 'dreadnaught' ||
          m.hullId === 'factory'
        ) {
          if (f.hp / Math.max(1, m.maxHp) < 0.22 && rollDeg > maxCrippledCapitalRollDeg) {
            maxCrippledCapitalRollDeg = rollDeg;
          }
        }
      }
    }

    // Fighters & gunships must visibly bank/roll in 3D space (not flat zero-roll)
    expect(maxStrikerRollDeg).toBeGreaterThanOrEqual(25);
    expect(maxGunshipRollDeg).toBeGreaterThanOrEqual(12);

    // Dying/crippled capitals (<22% HP) must exhibit dramatic hull listing
    expect(maxCrippledCapitalRollDeg).toBeGreaterThanOrEqual(12);

    // Strikers & drones must weave across a dramatic 3D vertical envelope (span >= 65 units)
    expect(maxAgileY - minAgileY).toBeGreaterThanOrEqual(65);
  });

  it('records deterministic localized HullHitRecords with normalized vectors, multi-section strikes, and killing-blow zero-G momentum', () => {
    const setup = SKIRMISH_PRESETS[1].setup; // Heavy capital & striker clash
    const logA = simulateBattle(setup);
    const logB = simulateBattle(setup);

    expect(logA.hullHits).toBeDefined();
    expect(logA.hullHits).toEqual(logB.hullHits);

    const hits = logA.hullHits!;
    expect(hits.length).toBeGreaterThan(30);

    const validSections = new Set(['bow', 'core', 'port', 'starboard', 'bridge', 'engines']);
    const observedSections = new Set<string>();
    const hitsPerEntity = new Map<string, number>();
    const killingBlowByEntity = new Map<string, (typeof hits)[number]>();

    for (const hit of hits) {
      expect(hit.time).toBeGreaterThanOrEqual(0);
      expect(hit.time).toBeLessThanOrEqual(logA.duration + 0.01);
      expect(hit.damage).toBeGreaterThan(0);
      expect(validSections.has(hit.section)).toBe(true);
      observedSections.add(hit.section);

      const nLen = Math.hypot(hit.localNormal[0], hit.localNormal[1], hit.localNormal[2]);
      expect(nLen).toBeCloseTo(1, 2);

      const dirLen = Math.hypot(
        hit.impactDirWorld[0],
        hit.impactDirWorld[1],
        hit.impactDirWorld[2],
      );
      expect(dirLen).toBeCloseTo(1, 2);

      expect(hit.overkillRatio).toBeGreaterThanOrEqual(0);

      hitsPerEntity.set(hit.entityId, (hitsPerEntity.get(hit.entityId) ?? 0) + 1);

      if (hit.isKillingBlow) {
        expect(hit.shieldAbsorbed).toBe(false);
        expect(hit.targetVelocity).toBeDefined();
        expect(hit.targetVelocity!.length).toBe(3);
        expect(hit.targetVelocity!.every((v) => Number.isFinite(v))).toBe(true);
        expect(hit.targetAngularVel).toBeDefined();
        expect(hit.targetAngularVel!.length).toBe(3);
        expect(hit.targetAngularVel!.every((v) => Number.isFinite(v))).toBe(true);
        killingBlowByEntity.set(hit.entityId, hit);
      }
    }

    // Combat impacts must span multiple distinct structural ship sections
    expect(observedSections.size).toBeGreaterThanOrEqual(4);

    // Every destroyed hero (non-drone) ship must have an exact killing-blow record with velocity
    const destroyedHeroes = logA.entities.filter((e) => !e.isDrone && e.deathTime !== null);
    expect(destroyedHeroes.length).toBeGreaterThan(0);
    for (const hero of destroyedHeroes) {
      const kb = killingBlowByEntity.get(hero.id);
      expect(kb).toBeDefined();
      expect(kb!.time).toBeCloseTo(hero.deathTime!, 2);
      expect(kb!.targetVelocity).toBeDefined();
      expect(kb!.targetAngularVel).toBeDefined();
      expect(hitsPerEntity.get(hero.id)!).toBeLessThanOrEqual(45);
    }
  });
});
