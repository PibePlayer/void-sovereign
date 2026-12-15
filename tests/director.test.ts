import { describe, expect, it } from 'vitest';
import { generateCameraScript } from '../src/core/combat/director';
import { simulateBattle } from '../src/core/combat/simulator';
import { SKIRMISH_PRESETS } from '../src/core/data/presets';
import { BattleLog, CameraScript } from '../src/core/types';

function assertContiguousScript(script: CameraScript, expectedDuration: number): void {
  expect(script.totalDuration).toBeCloseTo(expectedDuration, 2);
  expect(script.shots.length).toBeGreaterThanOrEqual(1);
  expect(script.shots[0].startTime).toBe(0);

  for (let i = 0; i < script.shots.length; i++) {
    const shot = script.shots[i];
    expect(shot.endTime).toBeGreaterThan(shot.startTime);
    expect(shot.fov).toBeGreaterThanOrEqual(30);
    expect(shot.fov).toBeLessThanOrEqual(75);
    expect(shot.slowMoFactor).toBeGreaterThan(0);
    expect(shot.slowMoFactor).toBeLessThanOrEqual(1);
    expect(shot.caption.length).toBeGreaterThan(0);
    if (i > 0) {
      expect(shot.startTime).toBe(script.shots[i - 1].endTime);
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
  it('produces strictly contiguous, deterministic CameraScripts across all official skirmish presets', () => {
    for (const preset of SKIRMISH_PRESETS) {
      const log = simulateBattle(preset.setup);
      const scriptA = generateCameraScript(log);
      const scriptB = generateCameraScript(log);

      expect(scriptA).toEqual(scriptB);
      assertContiguousScript(scriptA, log.duration);

      // Act 1 starts with wide establishing warp-in shot
      expect(scriptA.shots[0].act).toBe(1);
      expect(scriptA.shots[0].shotType).toBe('establishing');

      // Act 3 ends with aftermath_orbit
      const lastShot = scriptA.shots[scriptA.shots.length - 1];
      expect(lastShot.act).toBe(3);
      expect(lastShot.shotType).toBe('aftermath_orbit');
    }
  });

  it('includes a drone launch showcase in Act 1 and drone_launch beat when Klyx factories deploy', () => {
    const log = simulateBattle(SKIRMISH_PRESETS[0].setup);
    const script = generateCameraScript(log);

    const act1Shots = script.shots.filter((s) => s.act === 1);
    expect(act1Shots.length).toBeGreaterThanOrEqual(2);
    expect(act1Shots.some((s) => s.shotType === 'tracking' && Boolean(s.focusEntityId))).toBe(true);

    expect(script.beats.some((b) => b.eventType === 'warp_in')).toBe(true);
    expect(script.beats.some((b) => b.eventType === 'drone_launch')).toBe(true);
    expect(script.beats.some((b) => b.eventType === 'first_contact')).toBe(true);
    expect(script.beats.some((b) => b.eventType === 'battle_end')).toBe(true);
  });

  it('creates dedicated slowmo_kill shots (slowMoFactor 0.35) around capital_destroyed events', () => {
    const log = simulateBattle(SKIRMISH_PRESETS[0].setup);
    const capKills = log.events.filter(
      (e) => e.type === 'capital_destroyed' && e.time >= 10 && e.time <= log.duration - 2.2,
    );
    expect(capKills.length).toBeGreaterThan(0);

    const script = generateCameraScript(log);
    const slowMoShots = script.shots.filter((s) => s.shotType === 'slowmo_kill');
    expect(slowMoShots.length).toBeGreaterThan(0);

    for (const s of slowMoShots) {
      expect(s.slowMoFactor).toBeCloseTo(0.35, 2);
      expect(s.focusEntityId).toBeTruthy();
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
    // Inject two near-simultaneous capital kills in Act 2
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
    assertContiguousScript(script, 50);
    const slowMoAround24 = script.shots.find(
      (s) => s.shotType === 'slowmo_kill' && s.startTime <= 24.0 && s.endTime >= 24.4,
    );
    expect(slowMoAround24).toBeDefined();
    expect(slowMoAround24!.slowMoFactor).toBe(0.35);

    // Ultra-short battle (2.0s)
    const tinyLog: BattleLog = {
      ...baseLog,
      duration: 2.0,
      snapshots: baseLog.snapshots.slice(0, 11),
      events: baseLog.events.filter((e) => e.time <= 2.0),
    };
    const tinyScript = generateCameraScript(tinyLog);
    assertContiguousScript(tinyScript, 2.0);
  });
});
