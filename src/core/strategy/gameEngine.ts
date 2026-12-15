import { simulateBattle } from '../combat/simulator';
import {
  FACTIONS,
  HULLS,
  SPECIALS,
  TECH_TREE,
  WEAPONS,
  computeBlueprintCost,
  createStarterBlueprints,
} from '../data/catalog';
import { getStarMap } from '../data/maps';
import { hashStringSeed } from '../prng';
import {
  BattleFleetSpec,
  BattleLog,
  BattleReportSummary,
  BattleSetup,
  FactionId,
  Fleet,
  FleetOrder,
  FleetUnitStack,
  GameState,
  Planet,
  PlayerId,
  PlayerState,
  Sector,
  ShipBlueprint,
  TechId,
  TurnResolutionResult,
  TurnSubmission,
} from '../types';

export type BattleSimulatorFn = (setup: BattleSetup) => BattleLog;

export interface CreateNewMatchOptions {
  matchId?: string;
  mapId: string;
  mode: 'ai' | 'hotseat' | 'online';
  p1Name: string;
  p2Name: string;
  p1Faction: FactionId;
  p2Faction: FactionId;
  seed?: number;
  vpToWin?: number;
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
  totalCost: number;
}

const FLEET_NAMES = ['Flota Alfa', 'Flota Beta', 'Flota Gamma', 'Flota Delta'] as const;

export function getOpponentId(playerId: PlayerId): PlayerId {
  return playerId === 'p1' ? 'p2' : 'p1';
}

export function computeFleetValue(
  units: readonly FleetUnitStack[],
  blueprints: readonly ShipBlueprint[],
): number {
  const bpMap = new Map<string, ShipBlueprint>();
  for (const bp of blueprints) {
    bpMap.set(bp.id, bp);
  }
  let total = 0;
  for (const stack of units) {
    if (stack.count <= 0) continue;
    const bp = bpMap.get(stack.blueprintId);
    if (bp) {
      total += bp.totalCost * stack.count;
    }
  }
  return total;
}

export function countFleetShips(fleet: Pick<Fleet, 'units'>): number {
  let sum = 0;
  for (const stack of fleet.units) {
    if (stack.count > 0) sum += stack.count;
  }
  return sum;
}

export function hasActiveShips(fleet: Fleet): boolean {
  return fleet.planetId !== null && fleet.respawnCooldown === 0 && countFleetShips(fleet) > 0;
}

export function mergeUnitStacks(
  base: readonly FleetUnitStack[],
  additions: readonly FleetUnitStack[],
): FleetUnitStack[] {
  const map = new Map<string, number>();
  for (const s of base) {
    if (s.count > 0) {
      map.set(s.blueprintId, (map.get(s.blueprintId) ?? 0) + s.count);
    }
  }
  for (const s of additions) {
    if (s.count > 0) {
      map.set(s.blueprintId, (map.get(s.blueprintId) ?? 0) + s.count);
    }
  }
  const result: FleetUnitStack[] = [];
  for (const [blueprintId, count] of map.entries()) {
    if (count > 0) {
      result.push({ blueprintId, count });
    }
  }
  return result;
}

export function getPlayerSectorsControlled(
  state: GameState,
  playerId: PlayerId,
): Sector[] {
  return state.sectors.filter(
    (sector) =>
      sector.planetIds.length > 0 &&
      sector.planetIds.every((pid) => state.planets[pid]?.ownerId === playerId),
  );
}

export function getPlayerIncome(state: GameState, playerId: PlayerId): number {
  let income = 0;
  for (const planet of Object.values(state.planets)) {
    if (planet.ownerId === playerId) {
      income += planet.resourceYield;
    }
  }
  const controlledSectors = getPlayerSectorsControlled(state, playerId);
  for (const sector of controlledSectors) {
    income += sector.bonusYield;
  }
  return income;
}

export function getVisiblePlanetIds(
  state: GameState,
  playerId: PlayerId,
): Set<string> {
  const visible = new Set<string>();
  const anchorIds = new Set<string>();

  for (const planet of Object.values(state.planets)) {
    if (planet.ownerId === playerId) {
      anchorIds.add(planet.id);
    }
  }

  const player = state.players[playerId];
  for (const fleet of player.fleets) {
    if (fleet.planetId !== null && fleet.respawnCooldown === 0) {
      anchorIds.add(fleet.planetId);
    }
  }

  for (const pid of anchorIds) {
    visible.add(pid);
    const planet = state.planets[pid];
    if (planet) {
      for (const neighborId of planet.neighbors) {
        visible.add(neighborId);
      }
    }
  }

  return visible;
}

export function isBlueprintValidForPlayer(
  player: Pick<PlayerState, 'factionId' | 'unlockedTechs'>,
  bp: ShipBlueprint,
): { valid: boolean; reason?: string } {
  if (bp.factionId !== player.factionId) {
    return { valid: false, reason: `Blueprint ${bp.id} faction mismatch` };
  }
  const hull = HULLS[bp.hullId];
  if (!hull) {
    return { valid: false, reason: `Unknown hull ${bp.hullId}` };
  }
  const weapon = WEAPONS[bp.weaponId];
  if (!weapon) {
    return { valid: false, reason: `Unknown weapon ${bp.weaponId}` };
  }
  const special = SPECIALS[bp.specialId];
  if (!special) {
    return { valid: false, reason: `Unknown special ${bp.specialId}` };
  }
  if (!hull.allowedWeapons.includes(bp.weaponId)) {
    return {
      valid: false,
      reason: `Weapon ${bp.weaponId} not allowed on hull ${bp.hullId}`,
    };
  }
  if (!hull.allowedSpecials.includes(bp.specialId)) {
    return {
      valid: false,
      reason: `Special ${bp.specialId} not allowed on hull ${bp.hullId}`,
    };
  }
  if (hull.requiredTech && !player.unlockedTechs.includes(hull.requiredTech)) {
    return { valid: false, reason: `Missing hull tech ${hull.requiredTech}` };
  }
  if (weapon.requiredTech && !player.unlockedTechs.includes(weapon.requiredTech)) {
    return { valid: false, reason: `Missing weapon tech ${weapon.requiredTech}` };
  }
  if (special.requiredTech && !player.unlockedTechs.includes(special.requiredTech)) {
    return { valid: false, reason: `Missing special tech ${special.requiredTech}` };
  }
  return { valid: true };
}

function createInitialFleets(
  playerId: PlayerId,
  blueprints: ShipBlueprint[],
  homePlanetId: string,
  secondPlanetId: string,
): Fleet[] {
  const strikerBp = blueprints.find((b) => b.hullId === 'striker') ?? blueprints[0];
  const gunshipBp = blueprints.find((b) => b.hullId === 'gunship') ?? strikerBp;

  const fleetConfigs: { planetId: string; units: FleetUnitStack[] }[] = [
    {
      planetId: homePlanetId,
      units: mergeUnitStacks(
        [{ blueprintId: strikerBp.id, count: 4 }],
        [{ blueprintId: gunshipBp.id, count: 2 }],
      ),
    },
    {
      planetId: secondPlanetId,
      units: mergeUnitStacks(
        [{ blueprintId: strikerBp.id, count: 3 }],
        [{ blueprintId: gunshipBp.id, count: 1 }],
      ),
    },
    {
      planetId: homePlanetId,
      units: [{ blueprintId: strikerBp.id, count: 3 }],
    },
    {
      planetId: homePlanetId,
      units: [{ blueprintId: strikerBp.id, count: 2 }],
    },
  ];

  return fleetConfigs.map((cfg, index) => ({
    id: `${playerId}-fleet-${index}`,
    ownerId: playerId,
    index,
    name: FLEET_NAMES[index],
    planetId: cfg.planetId,
    units: cfg.units,
    totalValue: computeFleetValue(cfg.units, blueprints),
    respawnCooldown: 0,
  }));
}

export function createNewMatch(options: CreateNewMatchOptions): GameState {
  const map = getStarMap(options.mapId);
  const seed =
    options.seed ??
    hashStringSeed(
      `${options.matchId ?? 'void-sovereign'}:${options.mapId}:${options.p1Faction}:${options.p2Faction}`,
    );
  const matchId = options.matchId ?? `match-${map.id}-${seed}`;

  const p1ColonySet = new Set(map.p1InitialColonies);
  const p2ColonySet = new Set(map.p2InitialColonies);

  const planets: Record<string, Planet> = {};
  for (const p of map.planets) {
    let ownerId: PlayerId | null = null;
    if (p1ColonySet.has(p.id)) ownerId = 'p1';
    else if (p2ColonySet.has(p.id)) ownerId = 'p2';
    planets[p.id] = {
      ...p,
      neighbors: [...p.neighbors],
      ownerId,
    };
  }

  const sectors: Sector[] = map.sectors.map((s) => ({
    ...s,
    planetIds: [...s.planetIds],
  }));

  const p1Blueprints = createStarterBlueprints(options.p1Faction);
  const p2Blueprints = createStarterBlueprints(options.p2Faction);

  const p1SecondNode =
    map.p1InitialColonies.find((id) => id !== map.p1StartPlanetId) ??
    map.p1StartPlanetId;
  const p2SecondNode =
    map.p2InitialColonies.find((id) => id !== map.p2StartPlanetId) ??
    map.p2StartPlanetId;

  const p1State: PlayerState = {
    id: 'p1',
    name: options.p1Name,
    factionId: options.p1Faction,
    isAi: false,
    victoryPoints: 0,
    credits: 0,
    unlockedTechs: [...FACTIONS[options.p1Faction].starterTechs],
    researchingTechId: null,
    blueprints: p1Blueprints,
    fleets: createInitialFleets('p1', p1Blueprints, map.p1StartPlanetId, p1SecondNode),
    enemyIntel: {},
  };

  const p2State: PlayerState = {
    id: 'p2',
    name: options.p2Name,
    factionId: options.p2Faction,
    isAi: options.mode === 'ai',
    victoryPoints: 0,
    credits: 0,
    unlockedTechs: [...FACTIONS[options.p2Faction].starterTechs],
    researchingTechId: null,
    blueprints: p2Blueprints,
    fleets: createInitialFleets('p2', p2Blueprints, map.p2StartPlanetId, p2SecondNode),
    enemyIntel: {},
  };

  const state: GameState = {
    matchId,
    mapId: map.id,
    turn: 1,
    vpToWin: options.vpToWin ?? 25,
    mode: options.mode,
    seed,
    planets,
    sectors,
    players: {
      p1: p1State,
      p2: p2State,
    },
    battleReports: [],
    winner: null,
    winReason: null,
    turnLog: [
      `Turno 1: Partida iniciada en ${map.name} (${options.p1Name} vs ${options.p2Name}).`,
    ],
  };

  state.players.p1.credits = getPlayerIncome(state, 'p1');
  state.players.p2.credits = getPlayerIncome(state, 'p2');

  return state;
}

export function validateSubmission(
  state: GameState,
  submission: TurnSubmission,
): ValidationResult {
  const errors: string[] = [];
  let totalCost = 0;

  if (state.winner !== null) {
    errors.push('Match has already ended');
  }
  if (submission.turn !== state.turn) {
    errors.push(
      `Submission turn ${submission.turn} does not match current turn ${state.turn}`,
    );
  }

  const player = state.players[submission.playerId];
  if (!player) {
    return { valid: false, errors: [`Unknown player ${submission.playerId}`], totalCost: 0 };
  }

  const bpMap = new Map<string, ShipBlueprint>();
  for (const bp of player.blueprints) {
    bpMap.set(bp.id, bp);
  }

  // Validate new blueprints
  for (const newBp of submission.newBlueprints ?? []) {
    if (bpMap.has(newBp.id)) {
      errors.push(`Duplicate blueprint id ${newBp.id}`);
      continue;
    }
    const check = isBlueprintValidForPlayer(player, newBp);
    if (!check.valid) {
      errors.push(check.reason ?? `Invalid blueprint ${newBp.id}`);
      continue;
    }
    bpMap.set(newBp.id, {
      ...newBp,
      totalCost: computeBlueprintCost(newBp.hullId, newBp.weaponId, newBp.specialId),
    });
  }

  // Validate research
  if (submission.researchTechId) {
    const tech = TECH_TREE[submission.researchTechId];
    const faction = FACTIONS[player.factionId];
    if (!tech) {
      errors.push(`Unknown tech ${submission.researchTechId}`);
    } else if (!faction.availableTechs.includes(submission.researchTechId)) {
      errors.push(
        `Tech ${submission.researchTechId} is not available for faction ${player.factionId}`,
      );
    } else if (player.unlockedTechs.includes(submission.researchTechId)) {
      errors.push(`Tech ${submission.researchTechId} is already unlocked`);
    } else {
      totalCost += tech.cost;
    }
  }

  // Validate fleet orders
  const fleetMap = new Map<string, Fleet>();
  for (const fleet of player.fleets) {
    fleetMap.set(fleet.id, fleet);
  }

  const seenFleets = new Set<string>();
  const colonizeTargets = new Set<string>();

  for (const order of submission.fleetOrders) {
    if (seenFleets.has(order.fleetId)) {
      errors.push(`Duplicate order for fleet ${order.fleetId}`);
      continue;
    }
    seenFleets.add(order.fleetId);

    const fleet = fleetMap.get(order.fleetId);
    if (!fleet) {
      errors.push(`Fleet ${order.fleetId} does not belong to ${submission.playerId}`);
      continue;
    }

    const isDestroyed = fleet.planetId === null || fleet.respawnCooldown > 0;
    const hasBuilds = (order.builds?.length ?? 0) > 0;

    if (isDestroyed) {
      if (order.type !== 'hold' || hasBuilds) {
        errors.push(`Destroyed fleet ${fleet.id} cannot receive action or build orders`);
      }
      continue;
    }

    // Validate builds
    let addedShips = 0;
    for (const stack of order.builds ?? []) {
      if (!Number.isInteger(stack.count) || stack.count <= 0) {
        errors.push(`Invalid build count ${stack.count} for fleet ${fleet.id}`);
        continue;
      }
      const bp = bpMap.get(stack.blueprintId);
      if (!bp) {
        errors.push(`Unknown blueprint ${stack.blueprintId} in build for fleet ${fleet.id}`);
        continue;
      }
      totalCost += bp.totalCost * stack.count;
      addedShips += stack.count;
    }

    const effectiveShipCount = countFleetShips(fleet) + addedShips;
    const currentPlanet = state.planets[fleet.planetId!];

    if (order.type === 'move') {
      if (!order.targetPlanetId) {
        errors.push(`Move order for fleet ${fleet.id} missing targetPlanetId`);
      } else if (!currentPlanet || !currentPlanet.neighbors.includes(order.targetPlanetId)) {
        errors.push(
          `Planet ${order.targetPlanetId} is not adjacent to ${fleet.planetId} for fleet ${fleet.id}`,
        );
      } else if (effectiveShipCount <= 0) {
        errors.push(`Fleet ${fleet.id} has no ships to move`);
      }
    } else if (order.type === 'colonize') {
      if (!currentPlanet) {
        errors.push(`Fleet ${fleet.id} is not at a valid planet`);
      } else if (currentPlanet.ownerId !== null) {
        errors.push(`Planet ${currentPlanet.id} is already owned and cannot be colonized`);
      } else if (effectiveShipCount <= 0) {
        errors.push(`Fleet ${fleet.id} has no ships to colonize`);
      } else if (colonizeTargets.has(currentPlanet.id)) {
        errors.push(`Multiple fleets ordered to colonize ${currentPlanet.id}`);
      } else {
        colonizeTargets.add(currentPlanet.id);
        totalCost += currentPlanet.colonizeCost;
      }
    } else if (order.type === 'bombard') {
      if (!currentPlanet) {
        errors.push(`Fleet ${fleet.id} is not at a valid planet`);
      } else if (
        currentPlanet.ownerId === null ||
        currentPlanet.ownerId === submission.playerId
      ) {
        errors.push(`Planet ${currentPlanet.id} is not an enemy colony`);
      } else if (effectiveShipCount <= 0) {
        errors.push(`Fleet ${fleet.id} has no ships to bombard`);
      }
    }
  }

  if (totalCost > player.credits) {
    errors.push(
      `Total spending (${totalCost}) exceeds available credits (${player.credits})`,
    );
  }

  return {
    valid: errors.length === 0,
    errors,
    totalCost,
  };
}

function deepCloneState(state: GameState): GameState {
  return JSON.parse(JSON.stringify(state)) as GameState;
}

function findRespawnPlanetId(state: GameState, playerId: PlayerId): string | null {
  const map = getStarMap(state.mapId);
  const homeId = playerId === 'p1' ? map.p1StartPlanetId : map.p2StartPlanetId;
  if (state.planets[homeId]?.ownerId === playerId) {
    return homeId;
  }
  const owned = Object.values(state.planets)
    .filter((p) => p.ownerId === playerId)
    .sort((a, b) => b.resourceYield - a.resourceYield || a.id.localeCompare(b.id));
  return owned.length > 0 ? owned[0].id : null;
}

function collectBlueprintsUsed(
  stacks: readonly FleetUnitStack[],
  playerBlueprints: readonly ShipBlueprint[],
): ShipBlueprint[] {
  const needed = new Set(stacks.filter((s) => s.count > 0).map((s) => s.blueprintId));
  return playerBlueprints
    .filter((bp) => needed.has(bp.id))
    .map((bp) => ({ ...bp }));
}

function distributeSurvivingStacks(
  fleets: Fleet[],
  survivingStacks: readonly FleetUnitStack[],
  playerBlueprints: readonly ShipBlueprint[],
): void {
  if (fleets.length === 0) return;

  if (fleets.length === 1) {
    const clean = survivingStacks
      .filter((s) => s.count > 0)
      .map((s) => ({ blueprintId: s.blueprintId, count: s.count }));
    fleets[0].units = clean;
    fleets[0].totalValue = computeFleetValue(clean, playerBlueprints);
    return;
  }

  // Record original contributions per blueprint
  const originalPerFleet = fleets.map((f) => {
    const m = new Map<string, number>();
    for (const s of f.units) {
      if (s.count > 0) m.set(s.blueprintId, (m.get(s.blueprintId) ?? 0) + s.count);
    }
    return m;
  });

  const allocatedPerFleet: Map<string, number>[] = fleets.map(() => new Map());

  for (const surv of survivingStacks) {
    if (surv.count <= 0) continue;
    const bpId = surv.blueprintId;
    const totalOrig = originalPerFleet.reduce((acc, m) => acc + (m.get(bpId) ?? 0), 0);
    if (totalOrig <= 0) {
      // Fallback: assign to first fleet
      allocatedPerFleet[0].set(bpId, (allocatedPerFleet[0].get(bpId) ?? 0) + surv.count);
      continue;
    }

    const cappedSurv = Math.min(surv.count, totalOrig);
    const shares = originalPerFleet.map((m, idx) => {
      const orig = m.get(bpId) ?? 0;
      const exact = (cappedSurv * orig) / totalOrig;
      const floor = Math.floor(exact);
      return { idx, orig, floor, rem: exact - floor };
    });

    let remaining = cappedSurv - shares.reduce((acc, s) => acc + s.floor, 0);
    const byRem = [...shares].sort((a, b) => b.rem - a.rem || a.idx - b.idx);
    for (const item of byRem) {
      if (remaining <= 0) break;
      if (item.floor < item.orig) {
        item.floor += 1;
        remaining -= 1;
      }
    }

    for (const item of shares) {
      if (item.floor > 0) {
        allocatedPerFleet[item.idx].set(bpId, item.floor);
      }
    }
  }

  for (let i = 0; i < fleets.length; i++) {
    const units: FleetUnitStack[] = [];
    for (const [blueprintId, count] of allocatedPerFleet[i].entries()) {
      if (count > 0) units.push({ blueprintId, count });
    }
    fleets[i].units = units;
    fleets[i].totalValue = computeFleetValue(units, playerBlueprints);
  }
}

function updateEnemyIntelAfterBattle(
  observer: PlayerState,
  enemyPlayer: PlayerState,
  enemyFleets: readonly Fleet[],
  preBattleSnapshots: Map<string, FleetUnitStack[]>,
  turn: number,
): void {
  for (const enemyFleet of enemyFleets) {
    const preStacks = preBattleSnapshots.get(enemyFleet.id) ?? [];
    const survivingStacks = enemyFleet.units.filter((s) => s.count > 0);
    const revealedStacks = survivingStacks.length > 0 ? survivingStacks : preStacks;
    const allSeenIds = new Set<string>([
      ...preStacks.map((s) => s.blueprintId),
      ...survivingStacks.map((s) => s.blueprintId),
    ]);
    const blueprints = enemyPlayer.blueprints
      .filter((bp) => allSeenIds.has(bp.id))
      .map((bp) => ({ ...bp }));

    observer.enemyIntel[enemyFleet.id] = {
      fleetId: enemyFleet.id,
      turnObserved: turn,
      blueprints,
      estimatedStacks: revealedStacks.map((s) => ({ ...s })),
    };
  }
}

function markDestroyedIfEmpty(fleet: Fleet, eventsLog: string[], ownerName: string): boolean {
  if (countFleetShips(fleet) <= 0) {
    fleet.units = [];
    fleet.totalValue = 0;
    fleet.planetId = null;
    fleet.respawnCooldown = 1;
    eventsLog.push(`${ownerName}: ${fleet.name} fue destruida en combate (reaparece en 1 turno).`);
    return true;
  }
  return false;
}

export function resolveTurn(
  state: GameState,
  p1Sub: TurnSubmission,
  p2Sub: TurnSubmission,
  battleSimulator: BattleSimulatorFn = simulateBattle,
): TurnResolutionResult {
  const nextState = deepCloneState(state);
  const eventsLog: string[] = [];
  const newBattles: BattleReportSummary[] = [];

  if (nextState.winner !== null) {
    return { nextState, newBattles, eventsLog };
  }

  const submissions: Record<PlayerId, TurnSubmission> = {
    p1: p1Sub,
    p2: p2Sub,
  };

  // Track fleets that were already destroyed at start of turn (cannot execute orders this turn)
  const initiallyDestroyedFleetIds = new Set<string>();
  for (const pid of ['p1', 'p2'] as PlayerId[]) {
    for (const fleet of nextState.players[pid].fleets) {
      if (fleet.planetId === null || fleet.respawnCooldown > 0) {
        initiallyDestroyedFleetIds.add(fleet.id);
      }
    }
  }

  const orderByFleetId = new Map<string, FleetOrder>();
  for (const pid of ['p1', 'p2'] as PlayerId[]) {
    for (const order of submissions[pid].fleetOrders) {
      orderByFleetId.set(order.fleetId, order);
    }
  }

  // Step 1: Register valid new blueprints
  for (const pid of ['p1', 'p2'] as PlayerId[]) {
    const player = nextState.players[pid];
    const sub = submissions[pid];
    const existingIds = new Set(player.blueprints.map((b) => b.id));

    for (const rawBp of sub.newBlueprints ?? []) {
      if (existingIds.has(rawBp.id)) continue;
      const check = isBlueprintValidForPlayer(player, rawBp);
      if (!check.valid) continue;
      const normalized: ShipBlueprint = {
        ...rawBp,
        totalCost: computeBlueprintCost(rawBp.hullId, rawBp.weaponId, rawBp.specialId),
      };
      player.blueprints.push(normalized);
      existingIds.add(normalized.id);
      eventsLog.push(`${player.name} registró el diseño "${normalized.name}" (${normalized.totalCost} cr).`);
    }
  }

  // Step 2: Spend non-banking credits on research, colonize reservations, and builds
  const reservedColonizePlanets: Record<PlayerId, Set<string>> = {
    p1: new Set<string>(),
    p2: new Set<string>(),
  };

  for (const pid of ['p1', 'p2'] as PlayerId[]) {
    const player = nextState.players[pid];
    const sub = submissions[pid];
    let remainingCredits = player.credits;

    // 2a. Research (1-turn delay -> unlocks in Step 9)
    player.researchingTechId = null;
    if (sub.researchTechId) {
      const techId: TechId = sub.researchTechId;
      const tech = TECH_TREE[techId];
      const faction = FACTIONS[player.factionId];
      if (
        tech &&
        faction.availableTechs.includes(techId) &&
        !player.unlockedTechs.includes(techId) &&
        tech.cost <= remainingCredits
      ) {
        remainingCredits -= tech.cost;
        player.researchingTechId = techId;
        eventsLog.push(`${player.name} inició investigación: ${tech.name} (${tech.cost} cr).`);
      }
    }

    // 2b. Reserve colonization costs before builds so colonization is never starved
    for (const fleet of player.fleets) {
      if (initiallyDestroyedFleetIds.has(fleet.id) || fleet.planetId === null) continue;
      const order = orderByFleetId.get(fleet.id);
      if (!order || order.type !== 'colonize') continue;
      const planet = nextState.planets[fleet.planetId];
      if (!planet || planet.ownerId !== null) continue;
      if (reservedColonizePlanets[pid].has(planet.id)) continue;
      if (planet.colonizeCost <= remainingCredits) {
        remainingCredits -= planet.colonizeCost;
        reservedColonizePlanets[pid].add(planet.id);
      }
    }

    // 2c. Fleet builds
    const bpMap = new Map<string, ShipBlueprint>();
    for (const bp of player.blueprints) {
      bpMap.set(bp.id, bp);
    }

    for (const fleet of player.fleets) {
      if (initiallyDestroyedFleetIds.has(fleet.id) || fleet.planetId === null) continue;
      const order = orderByFleetId.get(fleet.id);
      if (!order?.builds || order.builds.length === 0) continue;

      const approvedAdditions: FleetUnitStack[] = [];
      let builtCount = 0;
      let builtCost = 0;

      for (const stack of order.builds) {
        if (!Number.isInteger(stack.count) || stack.count <= 0) continue;
        const bp = bpMap.get(stack.blueprintId);
        if (!bp) continue;
        const cost = bp.totalCost * stack.count;
        if (cost <= remainingCredits) {
          remainingCredits -= cost;
          approvedAdditions.push({ blueprintId: bp.id, count: stack.count });
          builtCount += stack.count;
          builtCost += cost;
        }
      }

      if (approvedAdditions.length > 0) {
        fleet.units = mergeUnitStacks(fleet.units, approvedAdditions);
        fleet.totalValue = computeFleetValue(fleet.units, player.blueprints);
        eventsLog.push(
          `${player.name} reforzó ${fleet.name} con ${builtCount} nave(s) (${builtCost} cr).`,
        );
      }
    }
  }

  // Step 3: Respawn destroyed fleets whose cooldown expires
  for (const pid of ['p1', 'p2'] as PlayerId[]) {
    const player = nextState.players[pid];
    const emergencyBp =
      player.blueprints.find((b) => b.hullId === 'striker') ?? player.blueprints[0];

    for (const fleet of player.fleets) {
      if (fleet.respawnCooldown > 0) {
        fleet.respawnCooldown -= 1;
        if (fleet.respawnCooldown === 0) {
          const respawnPlanetId = findRespawnPlanetId(nextState, pid);
          if (respawnPlanetId && emergencyBp) {
            fleet.planetId = respawnPlanetId;
            fleet.units = [{ blueprintId: emergencyBp.id, count: 1 }];
            fleet.totalValue = computeFleetValue(fleet.units, player.blueprints);
            eventsLog.push(
              `${player.name}: ${fleet.name} reapareció en ${nextState.planets[respawnPlanetId].name} con 1 explorador.`,
            );
          } else {
            // No surviving colony to respawn at
            fleet.planetId = null;
            fleet.respawnCooldown = 1;
          }
        }
      }
    }
  }

  // Step 4: Simultaneous Movement & Combat Resolution
  interface MovePlan {
    fleet: Fleet;
    ownerId: PlayerId;
    originPlanetId: string;
    destPlanetId: string;
    isMoving: boolean;
    bounced: boolean;
  }

  const movePlans = new Map<string, MovePlan>();
  for (const pid of ['p1', 'p2'] as PlayerId[]) {
    for (const fleet of nextState.players[pid].fleets) {
      if (fleet.planetId === null || fleet.respawnCooldown > 0) continue;
      const originPlanetId = fleet.planetId;
      let destPlanetId = originPlanetId;
      let isMoving = false;

      if (!initiallyDestroyedFleetIds.has(fleet.id) && countFleetShips(fleet) > 0) {
        const order = orderByFleetId.get(fleet.id);
        if (order?.type === 'move' && order.targetPlanetId) {
          const originPlanet = nextState.planets[originPlanetId];
          if (originPlanet && originPlanet.neighbors.includes(order.targetPlanetId)) {
            destPlanetId = order.targetPlanetId;
            isMoving = true;
          }
        }
      }

      movePlans.set(fleet.id, {
        fleet,
        ownerId: pid,
        originPlanetId,
        destPlanetId,
        isMoving,
        bounced: false,
      });
    }
  }

  let battleCounter = 0;

  const runFleetEngagement = (
    locationId: string,
    locationName: string,
    locationColor: string,
    attackerId: PlayerId,
    defenderId: PlayerId,
    attackerFleets: Fleet[],
    defenderFleets: Fleet[],
  ): BattleLog => {
    battleCounter += 1;
    const attackerPlayer = nextState.players[attackerId];
    const defenderPlayer = nextState.players[defenderId];

    const preAttacker = new Map<string, FleetUnitStack[]>();
    let combinedAttackerStacks: FleetUnitStack[] = [];
    for (const f of attackerFleets) {
      preAttacker.set(
        f.id,
        f.units.filter((s) => s.count > 0).map((s) => ({ ...s })),
      );
      combinedAttackerStacks = mergeUnitStacks(combinedAttackerStacks, f.units);
    }

    const preDefender = new Map<string, FleetUnitStack[]>();
    let combinedDefenderStacks: FleetUnitStack[] = [];
    for (const f of defenderFleets) {
      preDefender.set(
        f.id,
        f.units.filter((s) => s.count > 0).map((s) => ({ ...s })),
      );
      combinedDefenderStacks = mergeUnitStacks(combinedDefenderStacks, f.units);
    }

    const attackerValueBefore = computeFleetValue(
      combinedAttackerStacks,
      attackerPlayer.blueprints,
    );
    const defenderValueBefore = computeFleetValue(
      combinedDefenderStacks,
      defenderPlayer.blueprints,
    );

    const battleId = `battle-t${nextState.turn}-${battleCounter}-${locationId}`;
    const battleSeed = hashStringSeed(
      `${nextState.seed}:t${nextState.turn}:${battleId}`,
    );

    const attackerSpec: BattleFleetSpec = {
      side: 'attacker',
      playerName: attackerPlayer.name,
      factionId: attackerPlayer.factionId,
      blueprints: collectBlueprintsUsed(combinedAttackerStacks, attackerPlayer.blueprints),
      stacks: combinedAttackerStacks,
    };

    const defenderSpec: BattleFleetSpec = {
      side: 'defender',
      playerName: defenderPlayer.name,
      factionId: defenderPlayer.factionId,
      blueprints: collectBlueprintsUsed(combinedDefenderStacks, defenderPlayer.blueprints),
      stacks: combinedDefenderStacks,
    };

    const setup: BattleSetup = {
      id: battleId,
      seed: battleSeed,
      planetName: locationName,
      planetColor: locationColor,
      nebulaSeed: hashStringSeed(`${battleSeed}:nebula`),
      attacker: attackerSpec,
      defender: defenderSpec,
    };

    const log = battleSimulator(setup);

    // Apply surviving stacks back to participating fleets
    distributeSurvivingStacks(
      attackerFleets,
      log.summary.attacker.survivingStacks,
      attackerPlayer.blueprints,
    );
    distributeSurvivingStacks(
      defenderFleets,
      log.summary.defender.survivingStacks,
      defenderPlayer.blueprints,
    );

    // Update enemy intel for BOTH players with revealed enemy blueprints and unit counts
    updateEnemyIntelAfterBattle(
      attackerPlayer,
      defenderPlayer,
      defenderFleets,
      preDefender,
      nextState.turn,
    );
    updateEnemyIntelAfterBattle(
      defenderPlayer,
      attackerPlayer,
      attackerFleets,
      preAttacker,
      nextState.turn,
    );

    const attackerValueAfter = attackerFleets.reduce((sum, f) => sum + f.totalValue, 0);
    const defenderValueAfter = defenderFleets.reduce((sum, f) => sum + f.totalValue, 0);

    for (const f of attackerFleets) {
      markDestroyedIfEmpty(f, eventsLog, attackerPlayer.name);
    }
    for (const f of defenderFleets) {
      markDestroyedIfEmpty(f, eventsLog, defenderPlayer.name);
    }

    const report: BattleReportSummary = {
      id: battleId,
      turn: nextState.turn,
      planetId: locationId,
      planetName: locationName,
      attackerId,
      defenderId,
      attackerValueBefore,
      defenderValueBefore,
      attackerValueAfter,
      defenderValueAfter,
      winner: log.winner,
      battleSetup: setup,
      battleLog: log,
    };

    newBattles.push(report);
    nextState.battleReports.push(report);

    const winnerLabel =
      log.winner === 'attacker'
        ? attackerPlayer.name
        : log.winner === 'defender'
          ? defenderPlayer.name
          : 'Empate';
    eventsLog.push(
      `Combate en ${locationName}: ${attackerPlayer.name} (${attackerValueBefore}->${attackerValueAfter}) vs ${defenderPlayer.name} (${defenderValueBefore}->${defenderValueAfter}). Victoria: ${winnerLabel}.`,
    );

    return log;
  };

  // 4a. Head-on lane collisions (P1 moves A->B while P2 moves B->A)
  const laneMap = new Map<string, { a: string; b: string; p1AB: MovePlan[]; p2BA: MovePlan[]; p1BA: MovePlan[]; p2AB: MovePlan[] }>();
  for (const plan of movePlans.values()) {
    if (!plan.isMoving) continue;
    const [a, b] =
      plan.originPlanetId < plan.destPlanetId
        ? [plan.originPlanetId, plan.destPlanetId]
        : [plan.destPlanetId, plan.originPlanetId];
    const key = `${a}<->${b}`;
    let entry = laneMap.get(key);
    if (!entry) {
      entry = { a, b, p1AB: [], p2BA: [], p1BA: [], p2AB: [] };
      laneMap.set(key, entry);
    }
    const isAB = plan.originPlanetId === a;
    if (plan.ownerId === 'p1') {
      if (isAB) entry.p1AB.push(plan);
      else entry.p1BA.push(plan);
    } else {
      if (isAB) entry.p2AB.push(plan);
      else entry.p2BA.push(plan);
    }
  }

  const sortedLaneKeys = Array.from(laneMap.keys()).sort();
  for (const key of sortedLaneKeys) {
    const lane = laneMap.get(key)!;
    const pairs: [MovePlan[], MovePlan[]][] = [];
    if (lane.p1AB.length > 0 && lane.p2BA.length > 0) {
      pairs.push([lane.p1AB, lane.p2BA]);
    }
    if (lane.p1BA.length > 0 && lane.p2AB.length > 0) {
      pairs.push([lane.p1BA, lane.p2AB]);
    }

    for (const [p1Plans, p2Plans] of pairs) {
      const p1Fleets = p1Plans.map((p) => p.fleet).filter((f) => countFleetShips(f) > 0);
      const p2Fleets = p2Plans.map((p) => p.fleet).filter((f) => countFleetShips(f) > 0);
      if (p1Fleets.length === 0 || p2Fleets.length === 0) continue;

      const planetA = nextState.planets[lane.a];
      const planetB = nextState.planets[lane.b];
      const log = runFleetEngagement(
        lane.a,
        `Tránsito ${planetA.name} ↔ ${planetB.name}`,
        planetA.color,
        'p1',
        'p2',
        p1Fleets,
        p2Fleets,
      );

      // Winner continues to destination; loser or draw bounces back to origin
      if (log.winner === 'attacker') {
        for (const p of p2Plans) p.bounced = true;
      } else if (log.winner === 'defender') {
        for (const p of p1Plans) p.bounced = true;
      } else {
        for (const p of p1Plans) p.bounced = true;
        for (const p of p2Plans) p.bounced = true;
      }
    }
  }

  // 4b. Execute remaining moves for surviving, non-bounced fleets
  for (const plan of movePlans.values()) {
    if (plan.fleet.planetId === null || plan.fleet.respawnCooldown > 0) continue;
    if (plan.isMoving && !plan.bounced) {
      plan.fleet.planetId = plan.destPlanetId;
    }
  }

  // 4c. Same-planet arrival / occupation collisions
  const sortedPlanetIds = Object.keys(nextState.planets).sort();
  for (const planetId of sortedPlanetIds) {
    const p1Fleets = nextState.players.p1.fleets.filter(
      (f) => f.planetId === planetId && hasActiveShips(f),
    );
    const p2Fleets = nextState.players.p2.fleets.filter(
      (f) => f.planetId === planetId && hasActiveShips(f),
    );

    if (p1Fleets.length === 0 || p2Fleets.length === 0) continue;

    const planet = nextState.planets[planetId];
    let attackerId: PlayerId = 'p1';
    let defenderId: PlayerId = 'p2';

    if (planet.ownerId === 'p1') {
      attackerId = 'p2';
      defenderId = 'p1';
    } else if (planet.ownerId === 'p2') {
      attackerId = 'p1';
      defenderId = 'p2';
    } else {
      const p1HadStationary = p1Fleets.some((f) => !(movePlans.get(f.id)?.isMoving));
      const p2HadStationary = p2Fleets.some((f) => !(movePlans.get(f.id)?.isMoving));
      if (p1HadStationary && !p2HadStationary) {
        attackerId = 'p2';
        defenderId = 'p1';
      } else {
        attackerId = 'p1';
        defenderId = 'p2';
      }
    }

    const attackerFleets = attackerId === 'p1' ? p1Fleets : p2Fleets;
    const defenderFleets = defenderId === 'p1' ? p1Fleets : p2Fleets;

    const log = runFleetEngagement(
      planet.id,
      planet.name,
      planet.color,
      attackerId,
      defenderId,
      attackerFleets,
      defenderFleets,
    );

    // Prevent opposing surviving fleets from staying stacked after a draw or partial battle
    const survivingAtt = attackerFleets.filter((f) => hasActiveShips(f));
    const survivingDef = defenderFleets.filter((f) => hasActiveShips(f));
    if (survivingAtt.length > 0 && survivingDef.length > 0) {
      const retreatGroup =
        log.winner === 'attacker'
          ? survivingDef
          : log.winner === 'defender'
            ? survivingAtt
            : [...survivingAtt, ...survivingDef];
      for (const f of retreatGroup) {
        const plan = movePlans.get(f.id);
        if (plan && plan.isMoving && plan.originPlanetId !== planetId) {
          f.planetId = plan.originPlanetId;
        }
      }
    }
  }

  // Step 5: Execute colonize orders (stayed at neutral planet, survived combat, cost paid)
  for (const pid of ['p1', 'p2'] as PlayerId[]) {
    const opponentId = getOpponentId(pid);
    const player = nextState.players[pid];

    for (const fleet of player.fleets) {
      if (initiallyDestroyedFleetIds.has(fleet.id)) continue;
      if (!hasActiveShips(fleet)) continue;
      const order = orderByFleetId.get(fleet.id);
      if (!order || order.type !== 'colonize') continue;
      const plan = movePlans.get(fleet.id);
      if (!plan || fleet.planetId !== plan.originPlanetId) continue;

      const planet = nextState.planets[fleet.planetId!];
      if (!planet || planet.ownerId !== null) continue;
      if (!reservedColonizePlanets[pid].has(planet.id)) continue;

      const enemyPresent = nextState.players[opponentId].fleets.some(
        (ef) => ef.planetId === planet.id && hasActiveShips(ef),
      );
      if (enemyPresent) continue;

      planet.ownerId = pid;
      reservedColonizePlanets[pid].delete(planet.id);
      eventsLog.push(`${player.name} colonizó ${planet.name} (+${planet.resourceYield} cr/turno).`);
    }
  }

  // Step 6: Execute bombard orders (stayed at enemy colony, survived combat -> neutralizes colony)
  for (const pid of ['p1', 'p2'] as PlayerId[]) {
    const opponentId = getOpponentId(pid);
    const player = nextState.players[pid];

    for (const fleet of player.fleets) {
      if (initiallyDestroyedFleetIds.has(fleet.id)) continue;
      if (!hasActiveShips(fleet)) continue;
      const order = orderByFleetId.get(fleet.id);
      if (!order || order.type !== 'bombard') continue;
      const plan = movePlans.get(fleet.id);
      if (!plan || fleet.planetId !== plan.originPlanetId) continue;

      const planet = nextState.planets[fleet.planetId!];
      if (!planet || planet.ownerId !== opponentId) continue;

      const enemyPresent = nextState.players[opponentId].fleets.some(
        (ef) => ef.planetId === planet.id && hasActiveShips(ef),
      );
      if (enemyPresent) continue;

      planet.ownerId = null;
      eventsLog.push(
        `${player.name} bombardeó la colonia en ${planet.name} (ahora neutral, rompiendo control enemigo).`,
      );
    }
  }

  // Step 7: Award Victory Points (+1 VP per Artifact Planet with surviving fleet in orbit)
  for (const planet of Object.values(nextState.planets)) {
    if (!planet.isArtifact || planet.vpPerTurn <= 0) continue;
    const p1Present = nextState.players.p1.fleets.some(
      (f) => f.planetId === planet.id && hasActiveShips(f),
    );
    const p2Present = nextState.players.p2.fleets.some(
      (f) => f.planetId === planet.id && hasActiveShips(f),
    );

    if (p1Present && !p2Present) {
      nextState.players.p1.victoryPoints += planet.vpPerTurn;
      eventsLog.push(
        `${nextState.players.p1.name} obtuvo +${planet.vpPerTurn} VP en el Artefacto ${planet.name} (Total: ${nextState.players.p1.victoryPoints}/${nextState.vpToWin}).`,
      );
    } else if (p2Present && !p1Present) {
      nextState.players.p2.victoryPoints += planet.vpPerTurn;
      eventsLog.push(
        `${nextState.players.p2.name} obtuvo +${planet.vpPerTurn} VP en el Artefacto ${planet.name} (Total: ${nextState.players.p2.victoryPoints}/${nextState.vpToWin}).`,
      );
    }
  }

  // Step 8: Check Win Conditions
  const countColonies = (pid: PlayerId): number =>
    Object.values(nextState.planets).filter((p) => p.ownerId === pid).length;
  const countTotalShips = (pid: PlayerId): number =>
    nextState.players[pid].fleets.reduce((sum, f) => sum + countFleetShips(f), 0);
  const totalFleetVal = (pid: PlayerId): number =>
    nextState.players[pid].fleets.reduce((sum, f) => sum + f.totalValue, 0);

  const p1Eliminated = countColonies('p1') === 0 && countTotalShips('p1') === 0;
  const p2Eliminated = countColonies('p2') === 0 && countTotalShips('p2') === 0;

  if (p1Eliminated && p2Eliminated) {
    nextState.winner = 'draw';
    nextState.winReason = 'Aniquilación mutua: ningún bando conserva colonias ni naves.';
  } else if (p1Eliminated) {
    nextState.winner = 'p2';
    nextState.winReason = `${nextState.players.p2.name} eliminó todas las colonias y flotas rivales.`;
  } else if (p2Eliminated) {
    nextState.winner = 'p1';
    nextState.winReason = `${nextState.players.p1.name} eliminó todas las colonias y flotas rivales.`;
  } else {
    const p1Reached = nextState.players.p1.victoryPoints >= nextState.vpToWin;
    const p2Reached = nextState.players.p2.victoryPoints >= nextState.vpToWin;

    if (p1Reached && !p2Reached) {
      nextState.winner = 'p1';
      nextState.winReason = `${nextState.players.p1.name} alcanzó ${nextState.players.p1.victoryPoints} Puntos de Victoria.`;
    } else if (p2Reached && !p1Reached) {
      nextState.winner = 'p2';
      nextState.winReason = `${nextState.players.p2.name} alcanzó ${nextState.players.p2.victoryPoints} Puntos de Victoria.`;
    } else if (p1Reached && p2Reached) {
      const p1Vp = nextState.players.p1.victoryPoints;
      const p2Vp = nextState.players.p2.victoryPoints;
      if (p1Vp > p2Vp) {
        nextState.winner = 'p1';
        nextState.winReason = `Desempate por mayor VP (${p1Vp} vs ${p2Vp}).`;
      } else if (p2Vp > p1Vp) {
        nextState.winner = 'p2';
        nextState.winReason = `Desempate por mayor VP (${p2Vp} vs ${p1Vp}).`;
      } else {
        const p1Val = totalFleetVal('p1');
        const p2Val = totalFleetVal('p2');
        if (p1Val > p2Val) {
          nextState.winner = 'p1';
          nextState.winReason = `Desempate por mayor valor de flota (${p1Val} vs ${p2Val} cr).`;
        } else if (p2Val > p1Val) {
          nextState.winner = 'p2';
          nextState.winReason = `Desempate por mayor valor de flota (${p2Val} vs ${p1Val} cr).`;
        } else {
          nextState.winner = 'draw';
          nextState.winReason = 'Empate absoluto en Puntos de Victoria y poderío de flota.';
        }
      }
    }
  }

  if (nextState.winner !== null && nextState.winReason) {
    eventsLog.push(`FIN DE PARTIDA: ${nextState.winReason}`);
  }

  // Step 9: Complete 1-turn tech research, compute next turn's fresh non-banking credits, increment turn
  for (const pid of ['p1', 'p2'] as PlayerId[]) {
    const player = nextState.players[pid];
    if (player.researchingTechId) {
      if (!player.unlockedTechs.includes(player.researchingTechId)) {
        player.unlockedTechs.push(player.researchingTechId);
      }
      const tech = TECH_TREE[player.researchingTechId];
      eventsLog.push(`${player.name} desbloqueó tecnología: ${tech.name}.`);
      player.researchingTechId = null;
    }
    // Non-banking economy: recompute credits fresh from colonies + full sector bonuses
    player.credits = getPlayerIncome(nextState, pid);
  }

  nextState.turn += 1;
  nextState.turnLog = [...nextState.turnLog, ...eventsLog].slice(-250);

  return {
    nextState,
    newBattles,
    eventsLog,
  };
}

export function serializeMatchState(state: GameState): string {
  return JSON.stringify(state);
}

export function deserializeMatchState(json: string): GameState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new Error(
      `Invalid match state JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid match state: expected JSON object');
  }

  const candidate = parsed as Partial<GameState>;
  if (
    typeof candidate.matchId !== 'string' ||
    typeof candidate.mapId !== 'string' ||
    typeof candidate.turn !== 'number' ||
    !candidate.planets ||
    !Array.isArray(candidate.sectors) ||
    !candidate.players?.p1 ||
    !candidate.players?.p2
  ) {
    throw new Error('Invalid match state: missing required fields');
  }

  return candidate as GameState;
}
