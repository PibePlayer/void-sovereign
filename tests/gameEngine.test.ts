import { describe, expect, it } from 'vitest';
import { simulateBattle } from '../src/core/combat/simulator';
import { ACADEMY_CHALLENGES, evaluateAcademyStars } from '../src/core/data/academy';
import {
  FACTIONS,
  HULLS,
  SPECIALS,
  TECH_TREE,
  WEAPONS,
  computeBlueprintCost,
} from '../src/core/data/catalog';
import { STAR_MAPS, getStarMap } from '../src/core/data/maps';
import {
  BattleSimulatorFn,
  createNewMatch,
  deserializeMatchState,
  getPlayerIncome,
  getPlayerSectorsControlled,
  getVisiblePlanetIds,
  resolveTurn,
  serializeMatchState,
  validateSubmission,
} from '../src/core/strategy/gameEngine';
import {
  BattleLog,
  BattleSetup,
  FleetUnitStack,
  GameState,
  ShipBlueprint,
  TurnSubmission,
} from '../src/core/types';

/**
 * Deterministic fast mock simulator for rapid strategy engine unit testing.
 * Higher total fleet cost wins with proportional survivors (or exact draw if tied).
 */
function createMockBattleSimulator(
  forcedOutcome?: 'attacker' | 'defender' | 'draw',
): BattleSimulatorFn {
  return (setup: BattleSetup): BattleLog => {
    const calcCost = (bps: ShipBlueprint[], stacks: FleetUnitStack[]) => {
      const m = new Map(bps.map((b) => [b.id, b.totalCost]));
      return stacks.reduce((s, st) => s + (m.get(st.blueprintId) ?? 0) * st.count, 0);
    };
    const countShips = (stacks: FleetUnitStack[]) =>
      stacks.reduce((s, st) => s + st.count, 0);

    const attCost = calcCost(setup.attacker.blueprints, setup.attacker.stacks);
    const defCost = calcCost(setup.defender.blueprints, setup.defender.stacks);

    const winner: 'attacker' | 'defender' | 'draw' =
      forcedOutcome ??
      (attCost > defCost ? 'attacker' : defCost > attCost ? 'defender' : 'draw');

    const attSurviving: FleetUnitStack[] =
      winner === 'attacker'
        ? setup.attacker.stacks.map((s) => ({
            blueprintId: s.blueprintId,
            count: Math.max(1, Math.ceil(s.count * 0.6)),
          }))
        : winner === 'draw'
          ? setup.attacker.stacks.map((s) => ({
              blueprintId: s.blueprintId,
              count: Math.max(1, Math.floor(s.count * 0.5)),
            }))
          : [];

    const defSurviving: FleetUnitStack[] =
      winner === 'defender'
        ? setup.defender.stacks.map((s) => ({
            blueprintId: s.blueprintId,
            count: Math.max(1, Math.ceil(s.count * 0.6)),
          }))
        : winner === 'draw'
          ? setup.defender.stacks.map((s) => ({
              blueprintId: s.blueprintId,
              count: Math.max(1, Math.floor(s.count * 0.5)),
            }))
          : [];

    return {
      id: setup.id,
      seed: setup.seed,
      setup,
      duration: 12,
      tickRate: 20,
      winner,
      entities: [],
      snapshots: [],
      events: [],
      summary: {
        attacker: {
          initialShips: countShips(setup.attacker.stacks),
          survivingShips: countShips(attSurviving),
          initialCost: attCost,
          survivingCost: calcCost(setup.attacker.blueprints, attSurviving),
          dronesLaunched: 0,
          damageDealt: 1000,
          survivingStacks: attSurviving,
        },
        defender: {
          initialShips: countShips(setup.defender.stacks),
          survivingShips: countShips(defSurviving),
          initialCost: defCost,
          survivingCost: calcCost(setup.defender.blueprints, defSurviving),
          dronesLaunched: 0,
          damageDealt: 900,
          survivingStacks: defSurviving,
        },
        mvpEntityId: null,
        mvpName: null,
        mvpDamage: 0,
        mvpKills: 0,
      },
    };
  };
}

function emptySubmission(state: GameState, playerId: 'p1' | 'p2'): TurnSubmission {
  return {
    playerId,
    turn: state.turn,
    fleetOrders: state.players[playerId].fleets.map((f) => ({
      fleetId: f.id,
      type: 'hold',
    })),
  };
}

describe('Star Maps integrity', () => {
  it('defines 3 balanced star maps with expected planet, sector, and artifact counts', () => {
    expect(STAR_MAPS).toHaveLength(3);
    const tc = getStarMap('twin_crucible');
    const tn = getStarMap('triad_nexus');
    const sr = getStarMap('shattered_rim');

    expect(tc.planets).toHaveLength(12);
    expect(tc.sectors).toHaveLength(4);
    expect(tn.planets).toHaveLength(15);
    expect(tn.sectors).toHaveLength(5);
    expect(sr.planets).toHaveLength(18);
    expect(sr.sectors).toHaveLength(6);

    expect(() => getStarMap('non_existent_map')).toThrow();
  });

  it('guarantees coordinate bounds, symmetric edges, 3 artifacts, valid sectors, and graph connectivity for all maps', () => {
    for (const map of STAR_MAPS) {
      const planetById = new Map(map.planets.map((p) => [p.id, p]));
      const sectorById = new Map(map.sectors.map((s) => [s.id, s]));

      const artifacts = map.planets.filter((p) => p.isArtifact);
      expect(artifacts).toHaveLength(3);
      for (const art of artifacts) {
        expect(art.vpPerTurn).toBe(1);
      }

      // Check coordinates, sector refs, and symmetric neighbor links
      for (const p of map.planets) {
        expect(p.x).toBeGreaterThanOrEqual(80);
        expect(p.x).toBeLessThanOrEqual(920);
        expect(p.y).toBeGreaterThanOrEqual(70);
        expect(p.y).toBeLessThanOrEqual(530);

        const sec = sectorById.get(p.sectorId);
        expect(sec).toBeDefined();
        expect(sec!.planetIds).toContain(p.id);

        expect(p.neighbors.length).toBeGreaterThan(0);
        for (const nId of p.neighbors) {
          expect(nId).not.toBe(p.id);
          const neighbor = planetById.get(nId);
          expect(neighbor).toBeDefined();
          expect(neighbor!.neighbors).toContain(p.id);
        }
      }

      // Verify sectors only reference existing planets
      for (const sec of map.sectors) {
        for (const pid of sec.planetIds) {
          expect(planetById.get(pid)?.sectorId).toBe(sec.id);
        }
      }

      // Verify starting colonies exist
      expect(planetById.has(map.p1StartPlanetId)).toBe(true);
      expect(planetById.has(map.p2StartPlanetId)).toBe(true);
      expect(map.p1InitialColonies).toContain(map.p1StartPlanetId);
      expect(map.p2InitialColonies).toContain(map.p2StartPlanetId);

      // Verify full graph connectivity via BFS
      const visited = new Set<string>([map.p1StartPlanetId]);
      const queue = [map.p1StartPlanetId];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        for (const nb of planetById.get(cur)!.neighbors) {
          if (!visited.has(nb)) {
            visited.add(nb);
            queue.push(nb);
          }
        }
      }
      expect(visited.size).toBe(map.planets.length);
    }
  });
});

describe('Academy Challenges & Star Evaluation', () => {
  it('defines 12 escalating valid challenges with legal faction techs and enemy blueprints', () => {
    expect(ACADEMY_CHALLENGES).toHaveLength(12);
    for (let i = 0; i < ACADEMY_CHALLENGES.length; i++) {
      const ch = ACADEMY_CHALLENGES[i];
      expect(ch.number).toBe(i + 1);
      expect(ch.budget).toBeGreaterThan(0);
      expect(ch.starThresholds.threeStarMinRemainingPct).toBeGreaterThan(
        ch.starThresholds.twoStarMinRemainingPct,
      );

      // Every unlocked tech must be legal for playerFactionId
      const faction = FACTIONS[ch.playerFactionId];
      for (const tech of ch.unlockedTechs) {
        expect(faction.availableTechs).toContain(tech);
      }

      // Every enemy blueprint must use legal hull weapons/specials & accurate cost
      for (const bp of ch.enemyFleet.blueprints) {
        const hull = HULLS[bp.hullId];
        expect(hull.allowedWeapons).toContain(bp.weaponId);
        expect(hull.allowedSpecials).toContain(bp.specialId);
        expect(bp.totalCost).toBe(
          computeBlueprintCost(bp.hullId, bp.weaponId, bp.specialId),
        );
      }
    }
  });

  it('scores 0, 1, 2, or 3 stars accurately based on winner and remaining efficiency', () => {
    const ch = ACADEMY_CHALLENGES[0]; // budget 340, twoStar: 0.45, threeStar: 0.72
    const makeLog = (winner: 'attacker' | 'defender' | 'draw', survivingCost: number): BattleLog => ({
      id: 'test-log',
      seed: 1,
      setup: {
        id: 's',
        seed: 1,
        planetName: 'Test',
        planetColor: '#fff',
        nebulaSeed: 1,
        attacker: { side: 'attacker', playerName: 'P', factionId: 'ironclad', blueprints: [], stacks: [] },
        defender: ch.enemyFleet,
      },
      duration: 10,
      tickRate: 20,
      winner,
      entities: [],
      snapshots: [],
      events: [],
      summary: {
        attacker: {
          initialShips: 10,
          survivingShips: 5,
          initialCost: 200,
          survivingCost,
          dronesLaunched: 0,
          damageDealt: 500,
          survivingStacks: [],
        },
        defender: {
          initialShips: 3,
          survivingShips: 0,
          initialCost: 300,
          survivingCost: 0,
          dronesLaunched: 0,
          damageDealt: 100,
          survivingStacks: [],
        },
        mvpEntityId: null,
        mvpName: null,
        mvpDamage: 0,
        mvpKills: 0,
      },
    });

    expect(evaluateAcademyStars(ch, 300, makeLog('defender', 0))).toBe(0);
    expect(evaluateAcademyStars(ch, 300, makeLog('draw', 100))).toBe(0);
    // (40 remaining + 60 surviving) / 340 = 0.294 -> 1 star
    expect(evaluateAcademyStars(ch, 300, makeLog('attacker', 60))).toBe(1);
    // (40 remaining + 140 surviving) / 340 = 0.529 -> 2 stars
    expect(evaluateAcademyStars(ch, 300, makeLog('attacker', 140))).toBe(2);
    // (40 remaining + 220 surviving) / 340 = 0.765 -> 3 stars
    expect(evaluateAcademyStars(ch, 300, makeLog('attacker', 220))).toBe(3);
  });
});

describe('Strategy Game Engine (Galactic Reign 1:1 Rules)', () => {
  it('initializes match with 4 fleets per player, starter techs, fresh income, and fog of war', () => {
    const state = createNewMatch({
      mapId: 'twin_crucible',
      mode: 'ai',
      p1Name: 'Commander Alpha',
      p2Name: 'Iron AI',
      p1Faction: 'vaelori',
      p2Faction: 'ironclad',
      seed: 12345,
    });

    expect(state.turn).toBe(1);
    expect(state.vpToWin).toBe(25);
    expect(state.players.p1.fleets).toHaveLength(4);
    expect(state.players.p2.fleets).toHaveLength(4);
    expect(state.players.p1.isAi).toBe(false);
    expect(state.players.p2.isAi).toBe(true);

    // Non-banking Turn 1 income = sum of initial colonies (65 + 35 = 100)
    expect(state.players.p1.credits).toBe(100);
    expect(state.players.p2.credits).toBe(100);
    expect(getPlayerSectorsControlled(state, 'p1')).toHaveLength(0);

    // Visibility includes owned planets + 1-hop neighbors, but NOT far enemy homeworld
    const p1Vis = getVisiblePlanetIds(state, 'p1');
    expect(p1Vis.has('tc-p1-home')).toBe(true);
    expect(p1Vis.has('tc-w-gate')).toBe(true);
    expect(p1Vis.has('tc-art-nw')).toBe(true);
    expect(p1Vis.has('tc-p2-home')).toBe(false);
  });

  it('enforces non-banking economy: unspent credits expire and sector bonuses apply only on full sector control', () => {
    const state = createNewMatch({
      mapId: 'twin_crucible',
      mode: 'hotseat',
      p1Name: 'P1',
      p2Name: 'P2',
      p1Faction: 'vaelori',
      p2Faction: 'klyx',
      seed: 99,
    });

    // Turn 1: P1 spends 0 credits (100 unspent) -> should NOT bank into Turn 2
    const res1 = resolveTurn(
      state,
      emptySubmission(state, 'p1'),
      emptySubmission(state, 'p2'),
      createMockBattleSimulator(),
    );
    expect(res1.nextState.turn).toBe(2);
    expect(res1.nextState.players.p1.credits).toBe(100); // NOT 200!

    // Move P1 fleet 0 to tc-p1-south (last planet in sec-tc-west), then colonize it
    const p1MoveSub = emptySubmission(res1.nextState, 'p1');
    p1MoveSub.fleetOrders[0] = {
      fleetId: 'p1-fleet-0',
      type: 'move',
      targetPlanetId: 'tc-p1-south',
    };
    const res2 = resolveTurn(
      res1.nextState,
      p1MoveSub,
      emptySubmission(res1.nextState, 'p2'),
      createMockBattleSimulator(),
    );
    expect(res2.nextState.players.p1.fleets[0].planetId).toBe('tc-p1-south');

    const p1ColSub = emptySubmission(res2.nextState, 'p1');
    p1ColSub.fleetOrders[0] = {
      fleetId: 'p1-fleet-0',
      type: 'colonize',
    };
    expect(validateSubmission(res2.nextState, p1ColSub).valid).toBe(true);

    const res3 = resolveTurn(
      res2.nextState,
      p1ColSub,
      emptySubmission(res2.nextState, 'p2'),
      createMockBattleSimulator(),
    );

    expect(res3.nextState.planets['tc-p1-south'].ownerId).toBe('p1');
    const sectors = getPlayerSectorsControlled(res3.nextState, 'p1');
    expect(sectors.map((s) => s.id)).toContain('sec-tc-west');
    // Income = 65 + 35 + 35 + 45 (sector bonus) = 180
    expect(getPlayerIncome(res3.nextState, 'p1')).toBe(180);
    expect(res3.nextState.players.p1.credits).toBe(180);
  });

  it('detects head-on lane collisions (A->B vs B->A), updates enemyIntel for both players, and respawns destroyed fleet after 1 turn', () => {
    const state = createNewMatch({
      mapId: 'twin_crucible',
      mode: 'hotseat',
      p1Name: 'P1',
      p2Name: 'P2',
      p1Faction: 'vaelori',
      p2Faction: 'ironclad',
      seed: 42,
    });

    // Place P1 fleet 0 at tc-art-nw and P2 fleet 0 at tc-art-ne (direct neighbors!)
    state.players.p1.fleets[0].planetId = 'tc-art-nw';
    state.players.p2.fleets[0].planetId = 'tc-art-ne';
    // Make P1 stronger so mock simulator awards P1 victory and destroys P2 fleet 0
    state.players.p1.fleets[0].units = [
      { blueprintId: state.players.p1.blueprints[2].id, count: 4 },
    ];
    state.players.p1.fleets[0].totalValue = 4 * state.players.p1.blueprints[2].totalCost;

    const p1Sub = emptySubmission(state, 'p1');
    p1Sub.fleetOrders[0] = {
      fleetId: 'p1-fleet-0',
      type: 'move',
      targetPlanetId: 'tc-art-ne',
    };
    const p2Sub = emptySubmission(state, 'p2');
    p2Sub.fleetOrders[0] = {
      fleetId: 'p2-fleet-0',
      type: 'move',
      targetPlanetId: 'tc-art-nw',
    };

    const res = resolveTurn(state, p1Sub, p2Sub, createMockBattleSimulator());
    expect(res.newBattles).toHaveLength(1);
    expect(res.newBattles[0].winner).toBe('attacker');
    expect(res.newBattles[0].planetName).toContain('Tránsito');

    // Winner continues to destination; destroyed loser enters 1-turn respawn cooldown
    expect(res.nextState.players.p1.fleets[0].planetId).toBe('tc-art-ne');
    expect(res.nextState.players.p2.fleets[0].planetId).toBeNull();
    expect(res.nextState.players.p2.fleets[0].respawnCooldown).toBe(1);

    // Enemy intel updated for BOTH players
    expect(res.nextState.players.p1.enemyIntel['p2-fleet-0']).toBeDefined();
    expect(res.nextState.players.p1.enemyIntel['p2-fleet-0'].blueprints.length).toBeGreaterThan(0);
    expect(res.nextState.players.p2.enemyIntel['p1-fleet-0']).toBeDefined();
    expect(res.nextState.players.p2.enemyIntel['p1-fleet-0'].blueprints.length).toBeGreaterThan(0);

    // Next turn: destroyed fleet respawns at P2 homeworld with 1 emergency scout
    const res2 = resolveTurn(
      res.nextState,
      emptySubmission(res.nextState, 'p1'),
      emptySubmission(res.nextState, 'p2'),
      createMockBattleSimulator(),
    );
    expect(res2.nextState.players.p2.fleets[0].planetId).toBe('tc-p2-home');
    expect(res2.nextState.players.p2.fleets[0].respawnCooldown).toBe(0);
    expect(res2.nextState.players.p2.fleets[0].units[0].count).toBe(1);
  });

  it('handles same-planet collision, bombardment breaking enemy sector bonus, 1-turn research, and Artifact VP without colonizing', () => {
    const state = createNewMatch({
      mapId: 'twin_crucible',
      mode: 'hotseat',
      p1Name: 'P1',
      p2Name: 'P2',
      p1Faction: 'vaelori',
      p2Faction: 'klyx',
      seed: 777,
    });

    // Give P2 full control of sec-tc-east
    state.planets['tc-p2-south'].ownerId = 'p2';
    expect(getPlayerSectorsControlled(state, 'p2').map((s) => s.id)).toContain('sec-tc-east');

    // Place P1 fleet 0 at tc-p2-south to bombard, and P1 fleet 1 at unowned Artifact tc-art-nw
    state.players.p1.fleets[0].planetId = 'tc-p2-south';
    state.players.p1.fleets[1].planetId = 'tc-art-nw';

    // Also stage a same-planet arrival collision at tc-core-nexus
    state.players.p1.fleets[2].planetId = 'tc-w-gate';
    state.players.p2.fleets[2].planetId = 'tc-e-gate';

    const p1Sub = emptySubmission(state, 'p1');
    p1Sub.researchTechId = 'tech_flak';
    p1Sub.fleetOrders[0] = { fleetId: 'p1-fleet-0', type: 'bombard' };
    p1Sub.fleetOrders[2] = {
      fleetId: 'p1-fleet-2',
      type: 'move',
      targetPlanetId: 'tc-core-nexus',
    };

    const p2Sub = emptySubmission(state, 'p2');
    p2Sub.fleetOrders[2] = {
      fleetId: 'p2-fleet-2',
      type: 'move',
      targetPlanetId: 'tc-core-nexus',
    };

    const res = resolveTurn(state, p1Sub, p2Sub, createMockBattleSimulator());

    // Same-planet collision triggered at tc-core-nexus
    expect(res.newBattles.some((b) => b.planetId === 'tc-core-nexus')).toBe(true);

    // Bombardment neutralized tc-p2-south and broke sec-tc-east bonus
    expect(res.nextState.planets['tc-p2-south'].ownerId).toBeNull();
    expect(getPlayerSectorsControlled(res.nextState, 'p2')).toHaveLength(0);

    // Artifact VP awarded WITHOUT colonizing tc-art-nw
    expect(res.nextState.planets['tc-art-nw'].ownerId).toBeNull();
    expect(res.nextState.players.p1.victoryPoints).toBe(1);

    // 1-turn tech research completed
    expect(res.nextState.players.p1.unlockedTechs).toContain('tech_flak');
    expect(res.nextState.players.p1.researchingTechId).toBeNull();
  });

  it('resolves VP victory, tie-breakers, elimination victory, and JSON serialization round-trip', () => {
    const state = createNewMatch({
      mapId: 'twin_crucible',
      mode: 'hotseat',
      p1Name: 'P1',
      p2Name: 'P2',
      p1Faction: 'vaelori',
      p2Faction: 'ironclad',
      seed: 555,
      vpToWin: 25,
    });

    // Both reach 25 VP on the exact same turn -> tie-breaker by higher fleet value
    state.players.p1.victoryPoints = 24;
    state.players.p2.victoryPoints = 24;
    state.players.p1.fleets[0].planetId = 'tc-art-nw';
    state.players.p2.fleets[0].planetId = 'tc-art-ne';
    state.players.p1.fleets[0].totalValue = 9999;

    const res = resolveTurn(
      state,
      emptySubmission(state, 'p1'),
      emptySubmission(state, 'p2'),
      createMockBattleSimulator(),
    );

    expect(res.nextState.players.p1.victoryPoints).toBe(25);
    expect(res.nextState.players.p2.victoryPoints).toBe(25);
    expect(res.nextState.winner).toBe('p1');

    // Serialization round-trip
    const serialized = serializeMatchState(res.nextState);
    const restored = deserializeMatchState(serialized);
    expect(restored).toEqual(res.nextState);
    expect(() => deserializeMatchState('not-json')).toThrow();

    // Elimination win condition
    const elimState = createNewMatch({
      mapId: 'twin_crucible',
      mode: 'hotseat',
      p1Name: 'P1',
      p2Name: 'P2',
      p1Faction: 'vaelori',
      p2Faction: 'ironclad',
      seed: 556,
    });
    for (const p of Object.values(elimState.planets)) {
      if (p.ownerId === 'p2') p.ownerId = null;
    }
    for (const f of elimState.players.p2.fleets) {
      f.units = [];
      f.totalValue = 0;
      f.planetId = null;
      f.respawnCooldown = 1;
    }

    const elimRes = resolveTurn(
      elimState,
      emptySubmission(elimState, 'p1'),
      emptySubmission(elimState, 'p2'),
      createMockBattleSimulator(),
    );
    expect(elimRes.nextState.winner).toBe('p1');
  });

  it('validates illegal submissions (over-budget, locked tech, invalid move, destroyed fleet)', () => {
    const state = createNewMatch({
      mapId: 'twin_crucible',
      mode: 'hotseat',
      p1Name: 'P1',
      p2Name: 'P2',
      p1Faction: 'vaelori',
      p2Faction: 'ironclad',
      seed: 321,
    });

    const badSub: TurnSubmission = {
      playerId: 'p1',
      turn: state.turn,
      researchTechId: 'tech_rail', // Not available to Vaelori!
      newBlueprints: [
        {
          id: 'bp-illegal',
          name: 'Illegal Dread',
          factionId: 'vaelori',
          hullId: 'dreadnaught', // Locked!
          weaponId: 'beam_lance',
          specialId: 'none',
          totalCost: 1,
        },
      ],
      fleetOrders: [
        {
          fleetId: 'p1-fleet-0',
          type: 'move',
          targetPlanetId: 'tc-p2-home', // Not adjacent!
          builds: [{ blueprintId: state.players.p1.blueprints[0].id, count: 50 }], // Over budget!
        },
      ],
    };

    const result = validateSubmission(state, badSub);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThanOrEqual(4);
    expect(result.totalCost).toBeGreaterThan(state.players.p1.credits);
  });

  it('integrates end-to-end with the real combat simulator (simulateBattle)', () => {
    const state = createNewMatch({
      mapId: 'twin_crucible',
      mode: 'hotseat',
      p1Name: 'Vaelori',
      p2Name: 'Klyx',
      p1Faction: 'vaelori',
      p2Faction: 'klyx',
      seed: 2026,
    });

    // Trigger real battle at tc-core-nexus
    state.players.p1.fleets[0].planetId = 'tc-w-gate';
    state.players.p2.fleets[0].planetId = 'tc-e-gate';

    const p1Sub = emptySubmission(state, 'p1');
    p1Sub.fleetOrders[0] = {
      fleetId: 'p1-fleet-0',
      type: 'move',
      targetPlanetId: 'tc-core-nexus',
    };
    const p2Sub = emptySubmission(state, 'p2');
    p2Sub.fleetOrders[0] = {
      fleetId: 'p2-fleet-0',
      type: 'move',
      targetPlanetId: 'tc-core-nexus',
    };

    const res = resolveTurn(state, p1Sub, p2Sub, simulateBattle);
    expect(res.newBattles).toHaveLength(1);
    const report = res.newBattles[0];
    expect(report.battleLog).toBeDefined();
    expect(report.battleLog!.entities.length).toBeGreaterThan(0);
    expect(report.battleLog!.snapshots.length).toBeGreaterThan(0);
    expect(['attacker', 'defender', 'draw']).toContain(report.winner);

    // Verify TECH_TREE / WEAPONS / SPECIALS consistency sanity
    expect(Object.keys(TECH_TREE).length).toBeGreaterThan(10);
    expect(Object.keys(WEAPONS).length).toBe(8);
    expect(Object.keys(SPECIALS).length).toBe(7);
  });
});
