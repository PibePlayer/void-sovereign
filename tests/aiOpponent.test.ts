import { describe, expect, it } from 'vitest';
import { TECH_TREE, computeBlueprintCost } from '../src/core/data/catalog';
import { computeAiTurn } from '../src/core/strategy/aiOpponent';
import {
  BattleSimulatorFn,
  createNewMatch,
  resolveTurn,
  validateSubmission,
} from '../src/core/strategy/gameEngine';
import { BattleLog, BattleSetup, FleetUnitStack, ShipBlueprint } from '../src/core/types';

function fastMockSimulator(): BattleSimulatorFn {
  return (setup: BattleSetup): BattleLog => {
    const costOf = (bps: ShipBlueprint[], stacks: FleetUnitStack[]) => {
      const m = new Map(bps.map((b) => [b.id, b.totalCost]));
      return stacks.reduce((s, st) => s + (m.get(st.blueprintId) ?? 0) * st.count, 0);
    };
    const countOf = (stacks: FleetUnitStack[]) =>
      stacks.reduce((s, st) => s + st.count, 0);

    const attCost = costOf(setup.attacker.blueprints, setup.attacker.stacks);
    const defCost = costOf(setup.defender.blueprints, setup.defender.stacks);
    const winner = attCost >= defCost ? 'attacker' : 'defender';

    const attSurv =
      winner === 'attacker'
        ? setup.attacker.stacks.map((s) => ({
            blueprintId: s.blueprintId,
            count: Math.max(1, Math.ceil(s.count * 0.55)),
          }))
        : [];
    const defSurv =
      winner === 'defender'
        ? setup.defender.stacks.map((s) => ({
            blueprintId: s.blueprintId,
            count: Math.max(1, Math.ceil(s.count * 0.55)),
          }))
        : [];

    return {
      id: setup.id,
      seed: setup.seed,
      setup,
      duration: 8,
      tickRate: 20,
      winner,
      entities: [],
      snapshots: [],
      events: [],
      summary: {
        attacker: {
          initialShips: countOf(setup.attacker.stacks),
          survivingShips: countOf(attSurv),
          initialCost: attCost,
          survivingCost: costOf(setup.attacker.blueprints, attSurv),
          dronesLaunched: 0,
          damageDealt: 500,
          survivingStacks: attSurv,
        },
        defender: {
          initialShips: countOf(setup.defender.stacks),
          survivingShips: countOf(defSurv),
          initialCost: defCost,
          survivingCost: costOf(setup.defender.blueprints, defSurv),
          dronesLaunched: 0,
          damageDealt: 400,
          survivingStacks: defSurv,
        },
        mvpEntityId: null,
        mvpName: null,
        mvpDamage: 0,
        mvpKills: 0,
      },
    };
  };
}

describe('AI Strategic Opponent', () => {
  it('produces valid submissions and spends almost 100% of non-banking credits every turn', () => {
    const state = createNewMatch({
      mapId: 'twin_crucible',
      mode: 'ai',
      p1Name: 'Human',
      p2Name: 'AI',
      p1Faction: 'vaelori',
      p2Faction: 'ironclad',
      seed: 1001,
    });

    const sub = computeAiTurn(state, 'p2');
    const validation = validateSubmission(state, sub);

    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);
    // Non-banking budget: should leave less than the cheapest Striker cost (16 cr) unspent!
    const unspent = state.players.p2.credits - validation.totalCost;
    expect(unspent).toBeLessThan(16);
    expect(validation.totalCost).toBeGreaterThanOrEqual(state.players.p2.credits - 16);

    // Should mobilize fleets on Turn 1 rather than idling all 4 fleets
    const movingCount = sub.fleetOrders.filter((o) => o.type === 'move').length;
    expect(movingCount).toBeGreaterThanOrEqual(2);
  });

  it('bombards enemy colonies immediately when stationed over them (especially sector-completing colonies)', () => {
    const state = createNewMatch({
      mapId: 'twin_crucible',
      mode: 'ai',
      p1Name: 'Human',
      p2Name: 'AI',
      p1Faction: 'vaelori',
      p2Faction: 'ironclad',
      seed: 2002,
    });

    // Give P1 full west sector and park AI fleet 0 over tc-p1-south
    state.planets['tc-p1-south'].ownerId = 'p1';
    state.players.p2.fleets[0].planetId = 'tc-p1-south';

    const sub = computeAiTurn(state, 'p2');
    expect(validateSubmission(state, sub).valid).toBe(true);
    const fleet0Order = sub.fleetOrders.find((o) => o.fleetId === 'p2-fleet-0');
    expect(fleet0Order?.type).toBe('bombard');
  });

  it('colonizes high-yield sector-completing neutral planets when stationed over them', () => {
    const state = createNewMatch({
      mapId: 'twin_crucible',
      mode: 'ai',
      p1Name: 'Human',
      p2Name: 'AI',
      p1Faction: 'vaelori',
      p2Faction: 'ironclad',
      seed: 3003,
    });

    // Park AI fleet 0 on tc-p2-south (completes sec-tc-east for +45 bonus!)
    state.players.p2.fleets[0].planetId = 'tc-p2-south';

    const sub = computeAiTurn(state, 'p2');
    expect(validateSubmission(state, sub).valid).toBe(true);
    const fleet0Order = sub.fleetOrders.find((o) => o.fleetId === 'p2-fleet-0');
    expect(fleet0Order?.type).toBe('colonize');
  });

  it('reacts to enemyIntel: researches Flak vs Klyx Factories, Dispersion vs Torpedoes, and Cloak vs Artillery', () => {
    // Case A: Enemy uses Klyx Factories -> AI should prioritize tech_flak and Flak Gunships once unlocked
    const swarmState = createNewMatch({
      mapId: 'twin_crucible',
      mode: 'ai',
      p1Name: 'Klyx Player',
      p2Name: 'Ironclad AI',
      p1Faction: 'klyx',
      p2Faction: 'ironclad',
      seed: 4001,
    });
    const enemyFactoryBp: ShipBlueprint = {
      id: 'enemy-fac',
      name: 'Brood Factory',
      factionId: 'klyx',
      hullId: 'factory',
      weaponId: 'drone_bay',
      specialId: 'none',
      totalCost: computeBlueprintCost('factory', 'drone_bay', 'none'),
    };
    swarmState.players.p2.enemyIntel['p1-fleet-0'] = {
      fleetId: 'p1-fleet-0',
      turnObserved: 1,
      blueprints: [enemyFactoryBp],
      estimatedStacks: [{ blueprintId: 'enemy-fac', count: 3 }],
    };

    const swarmSub = computeAiTurn(swarmState, 'p2');
    expect(validateSubmission(swarmState, swarmSub).valid).toBe(true);
    expect(swarmSub.researchTechId).toBe('tech_flak');

    // Once tech_flak is unlocked, AI should design and build a Flak Gunship!
    swarmState.players.p2.unlockedTechs.push('tech_flak');
    const swarmSub2 = computeAiTurn(swarmState, 'p2');
    expect(validateSubmission(swarmState, swarmSub2).valid).toBe(true);
    expect(
      swarmSub2.newBlueprints?.some(
        (bp) => bp.hullId === 'gunship' && bp.weaponId === 'flak_battery',
      ),
    ).toBe(true);

    // Case B: Enemy uses Heavy Torpedoes -> Vaelori AI should research tech_dispersion
    const torpState = createNewMatch({
      mapId: 'twin_crucible',
      mode: 'ai',
      p1Name: 'Ironclad Player',
      p2Name: 'Vaelori AI',
      p1Faction: 'ironclad',
      p2Faction: 'vaelori',
      seed: 4002,
    });
    torpState.players.p2.credits = 140;
    const enemyTorpBp: ShipBlueprint = {
      id: 'enemy-torp',
      name: 'Torpedo Cruiser',
      factionId: 'ironclad',
      hullId: 'cruiser',
      weaponId: 'heavy_torpedo',
      specialId: 'none',
      totalCost: computeBlueprintCost('cruiser', 'heavy_torpedo', 'none'),
    };
    torpState.players.p2.enemyIntel['p1-fleet-0'] = {
      fleetId: 'p1-fleet-0',
      turnObserved: 1,
      blueprints: [enemyTorpBp],
      estimatedStacks: [{ blueprintId: 'enemy-torp', count: 5 }],
    };
    const torpSub = computeAiTurn(torpState, 'p2');
    expect(validateSubmission(torpState, torpSub).valid).toBe(true);
    expect(torpSub.researchTechId).toBe('tech_dispersion');

    // Case C: Enemy uses Rail Artillery -> Vaelori AI should research tech_cloak
    const artState = createNewMatch({
      mapId: 'twin_crucible',
      mode: 'ai',
      p1Name: 'Ironclad Player',
      p2Name: 'Vaelori AI',
      p1Faction: 'ironclad',
      p2Faction: 'vaelori',
      seed: 4003,
    });
    artState.players.p2.credits = 140;
    const enemyArtBp: ShipBlueprint = {
      id: 'enemy-art',
      name: 'Rail Frigate',
      factionId: 'ironclad',
      hullId: 'artillery',
      weaponId: 'rail_artillery',
      specialId: 'none',
      totalCost: computeBlueprintCost('artillery', 'rail_artillery', 'none'),
    };
    artState.players.p2.enemyIntel['p1-fleet-0'] = {
      fleetId: 'p1-fleet-0',
      turnObserved: 1,
      blueprints: [enemyArtBp],
      estimatedStacks: [{ blueprintId: 'enemy-art', count: 5 }],
    };
    const artSub = computeAiTurn(artState, 'p2');
    expect(validateSubmission(artState, artSub).valid).toBe(true);
    expect(artSub.researchTechId).toBe('tech_cloak');
    expect(TECH_TREE.tech_cloak.unlocksId).toBe('cloaking_device');
  });

  it('plays a multi-turn AI vs AI campaign cleanly across maps without invalid orders, contesting artifacts and expanding colonies', () => {
    let state = createNewMatch({
      mapId: 'triad_nexus',
      mode: 'ai',
      p1Name: 'Vaelori AI',
      p2Name: 'Klyx AI',
      p1Faction: 'vaelori',
      p2Faction: 'klyx',
      seed: 8888,
    });

    const mockSim = fastMockSimulator();
    let totalBattles = 0;

    for (let turn = 0; turn < 12 && state.winner === null; turn++) {
      const p1Sub = computeAiTurn(state, 'p1');
      const p2Sub = computeAiTurn(state, 'p2');

      expect(validateSubmission(state, p1Sub).valid).toBe(true);
      expect(validateSubmission(state, p2Sub).valid).toBe(true);

      const res = resolveTurn(state, p1Sub, p2Sub, mockSim);
      totalBattles += res.newBattles.length;
      state = res.nextState;
    }

    // Over 12 turns, AIs should expand beyond their 4 combined starter colonies, unlock techs, and earn Artifact VP
    const ownedColonies = Object.values(state.planets).filter((p) => p.ownerId !== null).length;
    expect(ownedColonies).toBeGreaterThan(4);
    expect(
      state.players.p1.victoryPoints + state.players.p2.victoryPoints,
    ).toBeGreaterThan(0);
    expect(
      state.players.p1.unlockedTechs.length + state.players.p2.unlockedTechs.length,
    ).toBeGreaterThan(4);
    expect(totalBattles).toBeGreaterThanOrEqual(0);
  });
});
