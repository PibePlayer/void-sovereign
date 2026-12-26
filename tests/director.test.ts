import { describe, expect, it } from 'vitest';
import { generateCameraScript } from '../src/core/combat/director';
import { simulateBattle } from '../src/core/combat/simulator';
import { SKIRMISH_PRESETS } from '../src/core/data/presets';
import { BattleLog, CameraScript } from '../src/core/types';

function assertContiguousScript(
  script: CameraScript,
  expectedDuration: number,
  log?: BattleLog,
): void {
  expect(script.totalDuration).toBeCloseTo(expectedDuration, 2);
  expect(script.shots.length).toBeGreaterThanOrEqual(1);
  expect(script.shots[0].startTime).toBe(0);

  const metaMap = log ? new Map(log.entities.map((e) => [e.id, e])) : null;

  for (let i = 0; i < script.shots.length; i++) {
    const shot = script.shots[i];
    expect(shot.endTime).toBeGreaterThan(shot.startTime);
    expect(shot.fov).toBeGreaterThanOrEqual(26);
    expect(shot.fov).toBeLessThanOrEqual(75);
    if (shot.endFov !== undefined) {
      expect(shot.endFov).toBeGreaterThanOrEqual(24);
      expect(shot.endFov).toBeLessThanOrEqual(75);
    }
    expect(shot.slowMoFactor).toBeGreaterThan(0);
    expect(shot.slowMoFactor).toBeLessThanOrEqual(1);
    expect(shot.caption.length).toBeGreaterThan(0);
    if (i > 0) {
      expect(shot.startTime).toBe(script.shots[i - 1].endTime);
    }

    // Strict focus-entity liveness check for all non-slowmo_kill / non-aftermath_orbit shots
    if (
      metaMap &&
      shot.focusEntityId &&
      shot.shotType !== 'slowmo_kill' &&
      shot.shotType !== 'aftermath_orbit'
    ) {
      const meta = metaMap.get(shot.focusEntityId);
      expect(meta).toBeDefined();
      expect(meta!.spawnTime).toBeLessThanOrEqual(shot.startTime + 0.06);
      if (meta!.deathTime !== null) {
        expect(meta!.deathTime).toBeGreaterThanOrEqual(shot.endTime - 0.06);
      }
    }

    if (shot.whipToEntityId) {
      expect(shot.whipTime).toBeDefined();
      expect(shot.whipTime!).toBeGreaterThan(shot.startTime);
      expect(shot.whipTime!).toBeLessThan(shot.endTime);
    }
  }

  expect(script.shots[script.shots.length - 1].endTime).toBeCloseTo(expectedDuration, 2);

  // Beats must be sorted chronologically within [0, duration]
  for (let i = 0; i < script.beats.length; i++) {
    expect(script.beats[i].time).toBeGreaterThanOrEqual(0);
    expect(script.beats[i].time).toBeLessThanOrEqual(expectedDuration + 0.01);
    if (i > 0) {
      expect(script.beats[i].time).toBeGreaterThanOrEqual(script.beats[i - 1].time);
    }
  }
}

describe('generateCameraScript — 3-Act Hollywood Director', () => {
  it('produces strictly contiguous, deterministic CameraScripts with alive focus targets across all official skirmish presets', () => {
    for (const preset of SKIRMISH_PRESETS) {
      const log = simulateBattle(preset.setup);
      const scriptA = generateCameraScript(log);
      const scriptB = generateCameraScript(log);

      expect(scriptA).toEqual(scriptB);
      assertContiguousScript(scriptA, log.duration, log);

      // Act 1 starts with Hollywood warp_arrival -> bow_flyby choreography
      expect(scriptA.shots[0].act).toBe(1);
      expect(scriptA.shots[0].shotType).toBe('warp_arrival');
      expect(scriptA.shots[0].fov).toBe(58);
      expect(scriptA.shots[0].endFov).toBe(46);
      expect(scriptA.shots[0].endOffset).toBeDefined();
      expect(scriptA.shots[0].lookOffset?.[2]).toBeLessThan(0); // Biased toward -Z orbital planet
      expect(scriptA.shots[0].rollDeg).toBe(-5);
      expect(scriptA.shots[0].endRollDeg).toBe(2);
      expect(scriptA.shots[0].caption).toContain('Salto FTL');

      expect(scriptA.shots[1].act).toBe(1);
      expect(scriptA.shots[1].shotType).toBe('bow_flyby');
      expect(scriptA.shots[1].fov).toBe(34);
      expect(scriptA.shots[1].endFov).toBe(30);
      expect(scriptA.shots[1].endOffset).toBeDefined();
      expect(scriptA.shots[1].caption).toContain('Pasada de Proa');

      // Ensure all shot captions use consistent Spanish localization (no mixed English labels)
      for (const shot of scriptA.shots) {
        expect(shot.caption).not.toMatch(
          /\b(Warp Arrival|Critical Kill|Wingman Chase|Aftermath|Broadside Salvo|Over-the-Shoulder)\b/i,
        );
      }

      // Act 3 ends with dignified aftermath_orbit
      const lastShot = scriptA.shots[scriptA.shots.length - 1];
      expect(lastShot.act).toBe(3);
      expect(lastShot.shotType).toBe('aftermath_orbit');
      expect(lastShot.endOffset).toBeDefined();
      expect(lastShot.fov).toBe(44);
      expect(lastShot.endFov).toBe(38);
      expect(lastShot.caption).toContain('Órbita Final');
    }
  });

  it('includes a swarm_dive showcase in Act 1 and drone_launch beat when Klyx factories deploy', () => {
    const log = simulateBattle(SKIRMISH_PRESETS[0].setup);
    const script = generateCameraScript(log);

    const act1Shots = script.shots.filter((s) => s.act === 1);
    expect(act1Shots.length).toBe(3);
    expect(act1Shots[0].shotType).toBe('warp_arrival');
    expect(act1Shots[1].shotType).toBe('bow_flyby');
    expect(act1Shots[2].shotType).toBe('swarm_dive');
    expect(act1Shots[2].fov).toBe(58);
    expect(act1Shots[2].endFov).toBe(50);
    expect(act1Shots[2].rollDeg).toBe(8);
    expect(act1Shots[2].endRollDeg).toBe(-10);

    expect(script.beats.some((b) => b.eventType === 'warp_in')).toBe(true);
    expect(script.beats.some((b) => b.eventType === 'drone_launch')).toBe(true);
    expect(script.beats.some((b) => b.eventType === 'first_contact')).toBe(true);
    expect(script.beats.some((b) => b.eventType === 'battle_end')).toBe(true);
  });

  it('directs energetic Act II Hollywood variety (capital_broadside, whip_pan, over_shoulder, dogfight_chase)', () => {
    const log = simulateBattle(SKIRMISH_PRESETS[0].setup);
    const script = generateCameraScript(log);
    const act2Shots = script.shots.filter((s) => s.act === 2 && s.shotType !== 'slowmo_kill');

    expect(act2Shots.length).toBeGreaterThanOrEqual(6);

    // Energetic cuts — no sluggish 10s wide static lingers in Act II
    const avgDur =
      act2Shots.reduce((sum, s) => sum + (s.endTime - s.startTime), 0) / act2Shots.length;
    expect(avgDur).toBeGreaterThanOrEqual(2.5);
    expect(avgDur).toBeLessThanOrEqual(5.6);

    const types = new Set(act2Shots.map((s) => s.shotType));
    expect(types.has('capital_broadside')).toBe(true);
    expect(types.has('whip_pan')).toBe(true);
    expect(types.has('over_shoulder')).toBe(true);
    expect(types.has('dogfight_chase')).toBe(true);

    // Whip-pan shots must include target handoff, telephoto snap-zoom, and shake
    const whipShots = act2Shots.filter((s) => s.shotType === 'whip_pan');
    for (const w of whipShots) {
      expect(w.focusEntityId).toBeTruthy();
      expect(w.whipToEntityId).toBeTruthy();
      expect(w.whipTime).toBeGreaterThan(w.startTime);
      expect(w.whipTime).toBeLessThan(w.endTime);
      expect(w.endFov).toBeLessThan(w.fov);
      expect(w.shakeIntensity).toBeGreaterThanOrEqual(0.4);
    }

    // Capital broadsides must use low-angle telephoto framing with rule-of-thirds lookOffset
    const broadsideShots = act2Shots.filter((s) => s.shotType === 'capital_broadside');
    for (const b of broadsideShots) {
      expect(b.fov).toBeLessThanOrEqual(35);
      expect(b.endFov).toBeLessThanOrEqual(35);
      expect(b.lookOffset).toBeDefined();
      expect(b.endOffset).toBeDefined();
    }

    // Dogfight chase shots must use fast high-FOV with dynamic roll
    const dogfightShots = act2Shots.filter((s) => s.shotType === 'dogfight_chase');
    for (const d of dogfightShots) {
      expect(d.fov).toBeGreaterThanOrEqual(58);
      expect(d.fov).toBeLessThanOrEqual(66);
      expect(d.rollDeg).toBeDefined();
      expect(d.endRollDeg).toBeDefined();
    }
  });

  it('creates dedicated slowmo_kill shots (0.30-0.35x) with outward dolly and high shake around capital_destroyed events', () => {
    const log = simulateBattle(SKIRMISH_PRESETS[0].setup);
    const capKills = log.events.filter(
      (e) => e.type === 'capital_destroyed' && e.time >= 11 && e.time <= log.duration - 2.2,
    );
    expect(capKills.length).toBeGreaterThan(0);

    const script = generateCameraScript(log);
    const slowMoShots = script.shots.filter((s) => s.shotType === 'slowmo_kill');
    expect(slowMoShots.length).toBeGreaterThan(0);

    for (const s of slowMoShots) {
      expect(s.slowMoFactor).toBeGreaterThanOrEqual(0.3);
      expect(s.slowMoFactor).toBeLessThanOrEqual(0.35);
      expect(s.focusEntityId).toBeTruthy();
      expect(s.fov).toBe(36);
      expect(s.endFov).toBe(46);
      expect(s.endOffset).toBeDefined();
      expect(s.shakeIntensity).toBeCloseTo(0.9, 2);
      expect(s.endTime - s.startTime).toBeGreaterThanOrEqual(1.0);
      expect(s.endTime - s.startTime).toBeLessThanOrEqual(4.5);
    }

    // Critical beats should record capital_destroyed events
    const capBeats = script.beats.filter((b) => b.eventType === 'capital_destroyed');
    expect(capBeats.length).toBe(
      log.events.filter((e) => e.type === 'capital_destroyed').length,
    );
    expect(capBeats.every((b) => b.severity === 'critical')).toBe(true);
  });

  it('handles synthetic short battles and simultaneous capital kills without overlapping shots', () => {
    const baseLog = simulateBattle(SKIRMISH_PRESETS[1].setup);
    const syntheticEvents: BattleLog['events'] = [
      ...baseLog.events.filter((e) => e.time <= 50 && e.type !== 'capital_destroyed'),
      {
        id: 'syn-cap-1',
        time: 24.0,
        type: 'capital_destroyed',
        actorId: baseLog.entities[0].id,
        targetId: baseLog.entities[baseLog.entities.length - 1].id,
        position: [10, 5, -12],
        side: 'attacker',
        label: 'Synthetic Capital 1 Destroyed',
      },
      {
        id: 'syn-cap-2',
        time: 24.4,
        type: 'capital_destroyed',
        actorId: baseLog.entities[1]?.id ?? baseLog.entities[0].id,
        targetId: baseLog.entities[baseLog.entities.length - 1].id,
        position: [14, 2, -8],
        side: 'attacker',
        label: 'Synthetic Capital 2 Destroyed',
      },
    ];
    syntheticEvents.sort((a, b) => a.time - b.time);

    const syntheticLog: BattleLog = {
      ...baseLog,
      duration: 50,
      events: syntheticEvents,
    };

    const script = generateCameraScript(syntheticLog);
    assertContiguousScript(script, 50, syntheticLog);
    const slowMoAround24 = script.shots.find(
      (s) => s.shotType === 'slowmo_kill' && s.startTime <= 24.0 && s.endTime >= 24.4,
    );
    expect(slowMoAround24).toBeDefined();
    expect(slowMoAround24!.slowMoFactor).toBeGreaterThanOrEqual(0.3);
    expect(slowMoAround24!.slowMoFactor).toBeLessThanOrEqual(0.35);

    // Ultra-short battle (2.0s)
    const tinyLog: BattleLog = {
      ...baseLog,
      duration: 2.0,
      snapshots: baseLog.snapshots.slice(0, 11),
      events: baseLog.events.filter((e) => e.time <= 2.0),
    };
    const tinyScript = generateCameraScript(tinyLog);
    assertContiguousScript(tinyScript, 2.0, tinyLog);
  });

  it('NEVER focuses cloaked ships in Act II, NEVER focuses unspawned ships, keeps lookOffset gentle, and frames slowmo_kill BEFORE and THROUGH hull fracture', () => {
    // 1. Check all official skirmish presets + a dedicated stealth-heavy battle
    const stealthSetup = {
      id: 'director-stealth-visibility',
      seed: 31337,
      planetName: 'Shadow Veil',
      planetColor: '#818cf8',
      nebulaSeed: 31,
      attacker: {
        side: 'attacker' as const,
        playerName: 'Shadow Wing',
        factionId: 'vaelori' as const,
        blueprints: [
          {
            id: 'v-cloak-st',
            name: 'Phantom Striker',
            factionId: 'vaelori' as const,
            hullId: 'striker' as const,
            weaponId: 'pulse_laser' as const,
            specialId: 'cloaking_device' as const,
            totalCost: 35,
          },
          {
            id: 'v-cr-vis',
            name: 'Visible Cruiser',
            factionId: 'vaelori' as const,
            hullId: 'cruiser' as const,
            weaponId: 'beam_lance' as const,
            specialId: 'none' as const,
            totalCost: 110,
          },
        ],
        stacks: [
          { blueprintId: 'v-cloak-st', count: 14 },
          { blueprintId: 'v-cr-vis', count: 3 },
        ],
      },
      defender: {
        side: 'defender' as const,
        playerName: 'Siege Bastion',
        factionId: 'ironclad' as const,
        blueprints: [
          {
            id: 'i-bb',
            name: 'Iron Battleship',
            factionId: 'ironclad' as const,
            hullId: 'battleship' as const,
            weaponId: 'rail_artillery' as const,
            specialId: 'none' as const,
            totalCost: 220,
          },
          {
            id: 'i-art',
            name: 'Siege Battery',
            factionId: 'ironclad' as const,
            hullId: 'artillery' as const,
            weaponId: 'rail_artillery' as const,
            specialId: 'none' as const,
            totalCost: 120,
          },
        ],
        stacks: [
          { blueprintId: 'i-bb', count: 2 },
          { blueprintId: 'i-art', count: 4 },
        ],
      },
    };

    const logs = [...SKIRMISH_PRESETS.map((p) => simulateBattle(p.setup)), simulateBattle(stealthSetup)];
    let totalSlowMoChecked = 0;

    for (const log of logs) {
      const script = generateCameraScript(log);
      assertContiguousScript(script, log.duration, log);

      const metaMap = new Map(log.entities.map((e) => [e.id, e]));
      const idxMap = new Map(log.entities.map((e, i) => [e.id, i]));

      for (const shot of script.shots) {
        // Fix 2: Gentle & proportional lookOffset (<= 25% of closest camera distance)
        if (shot.lookOffset) {
          const startDist = Math.hypot(shot.offset[0], shot.offset[1], shot.offset[2]);
          const endDist = shot.endOffset
            ? Math.hypot(shot.endOffset[0], shot.endOffset[1], shot.endOffset[2])
            : startDist;
          const minDist = Math.min(startDist, endDist);
          const lookMag = Math.hypot(shot.lookOffset[0], shot.lookOffset[1], shot.lookOffset[2]);
          expect(lookMag).toBeLessThanOrEqual(minDist * 0.25 + 0.05);
        }

        // Fix 4: NEVER pick an unspawned ship as focusEntityId (except warp_arrival which has none)
        if (shot.focusEntityId && shot.shotType !== 'warp_arrival') {
          const meta = metaMap.get(shot.focusEntityId)!;
          expect(meta).toBeDefined();
          expect(meta.spawnTime).toBeLessThanOrEqual(shot.startTime + 1e-6);
        }

        // Fix 1: NEVER pick a cloaked ship as primary focus in Act II combat shots
        if (shot.act === 2 && shot.shotType !== 'slowmo_kill' && shot.focusEntityId) {
          const idx = idxMap.get(shot.focusEntityId)!;
          for (const snap of log.snapshots) {
            if (snap.time >= shot.startTime - 1e-6 && snap.time <= shot.endTime + 1e-6) {
              expect(snap.entities[idx].cloaked).toBe(false);
            }
          }
        }

        // Fix 3: slowmo_kill starts BEFORE deathTime and extends PAST deathTime + 2.0s (at 0.30x)
        if (shot.shotType === 'slowmo_kill' && shot.focusEntityId) {
          const victim = metaMap.get(shot.focusEntityId)!;
          expect(victim.deathTime).not.toBeNull();
          expect(shot.slowMoFactor).toBeCloseTo(0.3, 2);
          expect(shot.startTime).toBeLessThan(victim.deathTime!);
          expect(shot.endTime).toBeGreaterThanOrEqual(
            Math.min(log.duration - 0.6, victim.deathTime! + 2.0) - 0.01,
          );
          totalSlowMoChecked++;
        }
      }
    }

    expect(totalSlowMoChecked).toBeGreaterThan(0);
  });
});
