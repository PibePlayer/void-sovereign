import {
  FACTIONS,
  HULLS,
  SPECIALS,
  TECH_TREE,
  WEAPONS,
  computeBlueprintCost,
} from '../data/catalog';
import { Mulberry32, hashStringSeed } from '../prng';
import {
  FleetOrder,
  FleetUnitStack,
  GameState,
  HullId,
  PlayerId,
  PlayerState,
  ShipBlueprint,
  SpecialId,
  TechId,
  TurnSubmission,
  WeaponId,
} from '../types';
import {
  countFleetShips,
  getOpponentId,
  getPlayerSectorsControlled,
  getVisiblePlanetIds,
  hasActiveShips,
  isBlueprintValidForPlayer,
  validateSubmission,
} from './gameEngine';

interface ThreatProfile {
  swarmThreat: number;
  torpedoThreat: number;
  artilleryThreat: number;
  shieldThreat: number;
  dispersionThreat: number;
  capitalThreat: number;
  hasObservedIntel: boolean;
}

function analyzeEnemyIntel(
  state: GameState,
  aiPlayer: PlayerState,
  enemyPlayer: PlayerState,
): ThreatProfile {
  const profile: ThreatProfile = {
    swarmThreat: 0,
    torpedoThreat: 0,
    artilleryThreat: 0,
    shieldThreat: 0,
    dispersionThreat: 0,
    capitalThreat: 0,
    hasObservedIntel: false,
  };

  // Faction prior (light baseline before direct combat intel arrives)
  if (enemyPlayer.factionId === 'klyx') {
    profile.swarmThreat += 1.5;
  } else if (enemyPlayer.factionId === 'ironclad') {
    profile.torpedoThreat += 1.0;
    profile.artilleryThreat += 1.0;
  } else if (enemyPlayer.factionId === 'vaelori') {
    profile.shieldThreat += 1.5;
  }

  const intelEntries = Object.values(aiPlayer.enemyIntel);
  if (intelEntries.length > 0) {
    profile.hasObservedIntel = true;
  }

  for (const intel of intelEntries) {
    const recencyWeight = Math.max(0.4, 1.0 - (state.turn - intel.turnObserved) * 0.12);
    const bpMap = new Map<string, ShipBlueprint>();
    for (const bp of intel.blueprints) {
      bpMap.set(bp.id, bp);
    }

    for (const stack of intel.estimatedStacks) {
      if (stack.count <= 0) continue;
      const bp = bpMap.get(stack.blueprintId);
      if (!bp) continue;

      const weight = stack.count * recencyWeight;

      if (bp.hullId === 'factory' || bp.weaponId === 'drone_bay') {
        profile.swarmThreat += weight * 5.0;
      }
      if (bp.hullId === 'striker') {
        profile.swarmThreat += weight * 0.6;
      }
      if (bp.weaponId === 'heavy_torpedo') {
        profile.torpedoThreat += weight * 2.5;
      }
      if (bp.hullId === 'artillery' || bp.weaponId === 'rail_artillery') {
        profile.artilleryThreat += weight * 2.8;
        profile.torpedoThreat += weight * 1.2;
      }
      if (bp.weaponId === 'beam_lance') {
        profile.torpedoThreat += weight * 1.2;
      }
      if (bp.specialId === 'dispersion_matrix') {
        profile.dispersionThreat += weight * 2.5;
      }
      if (bp.hullId === 'battleship' || bp.hullId === 'dreadnaught') {
        profile.capitalThreat += weight * 3.0;
        if (bp.factionId === 'vaelori') {
          profile.shieldThreat += weight * 2.2;
        }
      }
      if (bp.factionId === 'vaelori' && (bp.hullId === 'cruiser' || bp.hullId === 'battleship' || bp.hullId === 'dreadnaught')) {
        profile.shieldThreat += weight * 1.0;
      }
    }
  }

  return profile;
}

function canCraftBlueprint(
  player: PlayerState,
  hullId: HullId,
  weaponId: WeaponId,
  specialId: SpecialId,
): boolean {
  const candidate: ShipBlueprint = {
    id: 'probe',
    name: 'probe',
    factionId: player.factionId,
    hullId,
    weaponId,
    specialId,
    totalCost: computeBlueprintCost(hullId, weaponId, specialId),
  };
  return isBlueprintValidForPlayer(player, candidate).valid;
}

function findOrPlanBlueprint(
  player: PlayerState,
  existingAndNew: ShipBlueprint[],
  newBlueprints: ShipBlueprint[],
  hullId: HullId,
  weaponId: WeaponId,
  specialId: SpecialId,
  name: string,
  turn: number,
): ShipBlueprint | null {
  const existing = existingAndNew.find(
    (b) => b.hullId === hullId && b.weaponId === weaponId && b.specialId === specialId,
  );
  if (existing) return existing;

  if (!canCraftBlueprint(player, hullId, weaponId, specialId)) {
    return null;
  }

  const bp: ShipBlueprint = {
    id: `ai-${player.id}-${hullId}-${weaponId}-${specialId}-t${turn}`,
    name,
    factionId: player.factionId,
    hullId,
    weaponId,
    specialId,
    totalCost: computeBlueprintCost(hullId, weaponId, specialId),
  };
  existingAndNew.push(bp);
  newBlueprints.push(bp);
  return bp;
}

function planCounterBlueprints(
  state: GameState,
  aiPlayer: PlayerState,
  threats: ThreatProfile,
): { allBlueprints: ShipBlueprint[]; newBlueprints: ShipBlueprint[] } {
  const allBlueprints = [...aiPlayer.blueprints];
  const newBlueprints: ShipBlueprint[] = [];

  // 1. Anti-swarm Flak Gunship
  if (threats.swarmThreat >= 2.0) {
    const special: SpecialId = canCraftBlueprint(aiPlayer, 'gunship', 'flak_battery', 'point_defense')
      ? 'point_defense'
      : canCraftBlueprint(aiPlayer, 'gunship', 'flak_battery', 'reactive_armor')
        ? 'reactive_armor'
        : 'none';
    findOrPlanBlueprint(
      aiPlayer,
      allBlueprints,
      newBlueprints,
      'gunship',
      'flak_battery',
      special,
      'Aegis Flak Interceptor',
      state.turn,
    );
  }

  // 2. Anti-Artillery Cloaked / Overdrive Striker
  if (threats.artilleryThreat >= 2.0) {
    if (canCraftBlueprint(aiPlayer, 'striker', 'pulse_laser', 'cloaking_device')) {
      findOrPlanBlueprint(
        aiPlayer,
        allBlueprints,
        newBlueprints,
        'striker',
        'pulse_laser',
        'cloaking_device',
        'Phantom Raider',
        state.turn,
      );
    } else if (canCraftBlueprint(aiPlayer, 'striker', 'pulse_laser', 'overdrive_thrusters')) {
      findOrPlanBlueprint(
        aiPlayer,
        allBlueprints,
        newBlueprints,
        'striker',
        'pulse_laser',
        'overdrive_thrusters',
        'Viper Striker',
        state.turn,
      );
    }
  }

  // 3. Anti-Torpedo / Heavy Burst Dispersion or Point Defense Cruiser/Battleship
  if (threats.torpedoThreat >= 2.0) {
    const lineWeapon: WeaponId = aiPlayer.unlockedTechs.includes('tech_beam') && threats.dispersionThreat < 2.5
      ? 'beam_lance'
      : aiPlayer.unlockedTechs.includes('tech_plasma')
        ? 'plasma_cannon'
        : aiPlayer.unlockedTechs.includes('tech_disruptor')
          ? 'disruptor_arc'
          : 'pulse_laser';

    if (canCraftBlueprint(aiPlayer, 'cruiser', lineWeapon, 'dispersion_matrix')) {
      findOrPlanBlueprint(
        aiPlayer,
        allBlueprints,
        newBlueprints,
        'cruiser',
        lineWeapon,
        'dispersion_matrix',
        'Prism Dispersion Cruiser',
        state.turn,
      );
    } else if (canCraftBlueprint(aiPlayer, 'cruiser', lineWeapon, 'point_defense')) {
      findOrPlanBlueprint(
        aiPlayer,
        allBlueprints,
        newBlueprints,
        'cruiser',
        lineWeapon,
        'point_defense',
        'Sentinel PD Cruiser',
        state.turn,
      );
    }
  }

  // 4. Anti-Shield Disruptor / Hack Cruiser
  if (threats.shieldThreat >= 2.0) {
    const special: SpecialId = canCraftBlueprint(aiPlayer, 'cruiser', 'disruptor_arc', 'hack_suite')
      ? 'hack_suite'
      : 'none';
    findOrPlanBlueprint(
      aiPlayer,
      allBlueprints,
      newBlueprints,
      'cruiser',
      'disruptor_arc',
      special,
      'Synapse Shieldbreaker',
      state.turn,
    );
  }

  // 5. General high-tier upgraded hulls unlocked by AI
  const primaryHeavyWeapon: WeaponId =
    threats.dispersionThreat >= 2.5
      ? aiPlayer.unlockedTechs.includes('tech_plasma')
        ? 'plasma_cannon'
        : 'pulse_laser'
      : aiPlayer.unlockedTechs.includes('tech_torpedo')
        ? 'heavy_torpedo'
        : aiPlayer.unlockedTechs.includes('tech_beam')
          ? 'beam_lance'
          : aiPlayer.unlockedTechs.includes('tech_rail')
            ? 'rail_artillery'
            : aiPlayer.unlockedTechs.includes('tech_plasma')
              ? 'plasma_cannon'
              : 'pulse_laser';

  const bestCapitalSpecial: SpecialId =
    threats.torpedoThreat >= 2.0 && aiPlayer.unlockedTechs.includes('tech_dispersion')
      ? 'dispersion_matrix'
      : aiPlayer.unlockedTechs.includes('tech_reactive_armor')
        ? 'reactive_armor'
        : aiPlayer.unlockedTechs.includes('tech_point_defense')
          ? 'point_defense'
          : aiPlayer.unlockedTechs.includes('tech_hack_suite')
            ? 'hack_suite'
            : 'none';

  if (aiPlayer.unlockedTechs.includes('tech_dreadnaught')) {
    const w = HULLS.dreadnaught.allowedWeapons.includes(primaryHeavyWeapon)
      ? primaryHeavyWeapon
      : 'beam_lance';
    const s = HULLS.dreadnaught.allowedSpecials.includes(bestCapitalSpecial)
      ? bestCapitalSpecial
      : 'none';
    findOrPlanBlueprint(
      aiPlayer,
      allBlueprints,
      newBlueprints,
      'dreadnaught',
      w,
      s,
      'Sovereign Dreadnaught',
      state.turn,
    );
  }

  if (aiPlayer.unlockedTechs.includes('tech_battleship')) {
    const w = HULLS.battleship.allowedWeapons.includes(primaryHeavyWeapon)
      ? primaryHeavyWeapon
      : 'plasma_cannon';
    const s = HULLS.battleship.allowedSpecials.includes(bestCapitalSpecial)
      ? bestCapitalSpecial
      : 'none';
    findOrPlanBlueprint(
      aiPlayer,
      allBlueprints,
      newBlueprints,
      'battleship',
      w,
      s,
      'Dominion Battleship',
      state.turn,
    );
  }

  if (aiPlayer.unlockedTechs.includes('tech_artillery')) {
    const artWeapon: WeaponId = aiPlayer.unlockedTechs.includes('tech_rail')
      ? 'rail_artillery'
      : aiPlayer.unlockedTechs.includes('tech_torpedo')
        ? 'heavy_torpedo'
        : 'beam_lance';
    findOrPlanBlueprint(
      aiPlayer,
      allBlueprints,
      newBlueprints,
      'artillery',
      artWeapon,
      'none',
      'Longbow Artillery',
      state.turn,
    );
  }

  if (
    aiPlayer.unlockedTechs.includes('tech_cruiser') &&
    primaryHeavyWeapon !== 'pulse_laser'
  ) {
    const s = HULLS.cruiser.allowedSpecials.includes(bestCapitalSpecial)
      ? bestCapitalSpecial
      : 'none';
    findOrPlanBlueprint(
      aiPlayer,
      allBlueprints,
      newBlueprints,
      'cruiser',
      primaryHeavyWeapon,
      s,
      'Vanguard Cruiser',
      state.turn,
    );
  }

  return { allBlueprints, newBlueprints };
}

function chooseResearchTech(
  state: GameState,
  aiPlayer: PlayerState,
  threats: ThreatProfile,
  availableBudget: number,
): TechId | null {
  const faction = FACTIONS[aiPlayer.factionId];
  const candidates = faction.availableTechs.filter(
    (t) => !aiPlayer.unlockedTechs.includes(t) && TECH_TREE[t].cost <= availableBudget,
  );
  if (candidates.length === 0) return null;

  // Keep enough budget on Turn 1 to still build some ships if possible, unless urgent counter
  const minPostResearchReserve = state.turn <= 2 ? 32 : 20;

  let bestTech: TechId | null = null;
  let bestScore = -Infinity;

  for (const techId of candidates) {
    const tech = TECH_TREE[techId];
    if (availableBudget - tech.cost < minPostResearchReserve && !threats.hasObservedIntel) {
      continue;
    }

    let score = 20 - tech.cost * 0.15;

    // Direct counter-matrix scoring
    if (techId === 'tech_flak') {
      score += 25 + threats.swarmThreat * 18;
    }
    if (techId === 'tech_dispersion') {
      score += 14 + threats.torpedoThreat * 18;
    }
    if (techId === 'tech_point_defense') {
      score += 12 + threats.torpedoThreat * 14 + threats.swarmThreat * 4;
    }
    if (techId === 'tech_cloak') {
      score += 12 + threats.artilleryThreat * 20;
    }
    if (techId === 'tech_overdrive') {
      score += 10 + threats.artilleryThreat * 12;
    }
    if (techId === 'tech_disruptor') {
      score += 12 + threats.shieldThreat * 15;
    }
    if (techId === 'tech_hack_suite') {
      score += 12 + threats.shieldThreat * 12 + threats.capitalThreat * 14 + threats.dispersionThreat * 10;
    }
    if (techId === 'tech_reactive_armor') {
      score += 12 + threats.swarmThreat * 8 + threats.dispersionThreat * 6;
    }

    // Core offensive / hull progression
    if (techId === 'tech_cruiser') {
      score += 24;
    }
    if (techId === 'tech_plasma') {
      score += 18 + threats.dispersionThreat * 10;
    }
    if (techId === 'tech_beam') {
      score += 18 + threats.shieldThreat * 8 - threats.dispersionThreat * 10;
    }
    if (techId === 'tech_torpedo') {
      score += 16 + threats.capitalThreat * 12 - threats.dispersionThreat * 12;
    }
    if (techId === 'tech_rail') {
      score += 15 + threats.capitalThreat * 10 - threats.dispersionThreat * 8;
    }
    if (techId === 'tech_artillery') {
      score += state.turn >= 3 ? 16 : 6;
    }
    if (techId === 'tech_battleship') {
      score += aiPlayer.credits >= 160 ? 28 : 4;
    }
    if (techId === 'tech_dreadnaught') {
      score += aiPlayer.credits >= 260 ? 34 : -15;
    }

    if (score > bestScore) {
      bestScore = score;
      bestTech = techId;
    }
  }

  return bestScore > 8 ? bestTech : null;
}

function bfsDistancesFrom(
  state: GameState,
  startPlanetId: string,
): { dist: Map<string, number>; firstHop: Map<string, string> } {
  const dist = new Map<string, number>();
  const firstHop = new Map<string, string>();
  dist.set(startPlanetId, 0);

  const queue: string[] = [startPlanetId];
  let head = 0;

  while (head < queue.length) {
    const curr = queue[head++];
    const d = dist.get(curr)!;
    const planet = state.planets[curr];
    if (!planet) continue;

    for (const nextId of planet.neighbors) {
      if (!dist.has(nextId)) {
        dist.set(nextId, d + 1);
        firstHop.set(nextId, d === 0 ? nextId : firstHop.get(curr)!);
        queue.push(nextId);
      }
    }
  }

  return { dist, firstHop };
}

function estimateVisibleEnemyStrengthAt(
  visiblePlanets: Set<string>,
  enemyPlayer: PlayerState,
  planetId: string,
): number {
  if (!visiblePlanets.has(planetId)) return 0;
  let value = 0;
  for (const fleet of enemyPlayer.fleets) {
    if (fleet.planetId === planetId && hasActiveShips(fleet)) {
      value += fleet.totalValue;
    }
  }
  return value;
}

function scoreBlueprintForBuilds(
  bp: ShipBlueprint,
  threats: ThreatProfile,
  budget: number,
): number {
  if (bp.totalCost > budget) return -Infinity;
  const hull = HULLS[bp.hullId];
  const weapon = WEAPONS[bp.weaponId];
  const special = SPECIALS[bp.specialId];

  let score = 20;

  // Counter-matrix weighting
  if (bp.weaponId === 'flak_battery') {
    score += 18 + threats.swarmThreat * 16;
  }
  if (bp.specialId === 'dispersion_matrix') {
    score += 14 + threats.torpedoThreat * 16;
  }
  if (bp.specialId === 'point_defense') {
    score += 12 + threats.torpedoThreat * 12;
  }
  if (bp.specialId === 'cloaking_device') {
    score += 12 + threats.artilleryThreat * 16;
  }
  if (bp.specialId === 'overdrive_thrusters' && bp.hullId === 'striker') {
    score += 10 + threats.artilleryThreat * 10;
  }
  if (bp.weaponId === 'disruptor_arc') {
    score += 14 + threats.shieldThreat * 14;
  }
  if (bp.specialId === 'hack_suite') {
    score += 14 + threats.shieldThreat * 10 + threats.capitalThreat * 12;
  }
  if (bp.specialId === 'reactive_armor') {
    score += 10 + threats.swarmThreat * 6;
  }

  // Dispersion counter: prefer fast firing weapons
  if (threats.dispersionThreat >= 2.5) {
    if (weapon.cooldown <= 1.4) score += 16;
    if (weapon.damage >= 100) score -= 18;
  }

  // Hull tier power scaling when affordable
  if (bp.hullId === 'dreadnaught' && budget >= bp.totalCost * 1.15) score += 32;
  if (bp.hullId === 'battleship' && budget >= bp.totalCost * 1.1) score += 26;
  if (bp.hullId === 'factory' && threats.swarmThreat < 4) score += 26;
  if (bp.hullId === 'cruiser') score += 20;
  if (bp.hullId === 'artillery') score += 16;
  if (bp.hullId === 'gunship') score += 14;
  if (bp.hullId === 'striker') score += 10 + threats.artilleryThreat * 6;

  // Reward upgraded weapons/specials over bare pulse_laser + none
  if (weapon.requiredTech !== null) score += 8;
  if (special.requiredTech !== null) score += 6;
  if (hull.hullClass === 'heavy' || hull.hullClass === 'capital') score += 4;

  return score;
}

export function computeAiTurn(
  state: GameState,
  aiPlayerId: PlayerId,
): TurnSubmission {
  const aiPlayer = state.players[aiPlayerId];
  const enemyId = getOpponentId(aiPlayerId);
  const enemyPlayer = state.players[enemyId];
  const rng = new Mulberry32(
    hashStringSeed(`${state.seed}:${state.turn}:${aiPlayerId}:ai`),
  );

  const visiblePlanets = getVisiblePlanetIds(state, aiPlayerId);
  const threats = analyzeEnemyIntel(state, aiPlayer, enemyPlayer);
  const { allBlueprints, newBlueprints } = planCounterBlueprints(state, aiPlayer, threats);

  const enemyControlledSectors = new Set(
    getPlayerSectorsControlled(state, enemyId).map((s) => s.id),
  );

  // Map each planet to how close AI is to completing its sector
  const sectorCompletionValue = new Map<string, number>();
  for (const sector of state.sectors) {
    let aiOwned = 0;
    let enemyOwned = 0;
    for (const pid of sector.planetIds) {
      const owner = state.planets[pid]?.ownerId;
      if (owner === aiPlayerId) aiOwned++;
      else if (owner === enemyId) enemyOwned++;
    }
    const missingForAi = sector.planetIds.length - aiOwned;
    for (const pid of sector.planetIds) {
      let val = 0;
      if (missingForAi === 1 && state.planets[pid]?.ownerId !== aiPlayerId) {
        val += sector.bonusYield * 2.2;
      } else if (missingForAi === 2 && state.planets[pid]?.ownerId !== aiPlayerId) {
        val += sector.bonusYield * 0.7;
      }
      if (enemyControlledSectors.has(sector.id) && state.planets[pid]?.ownerId === enemyId) {
        val += sector.bonusYield * 2.0;
      } else if (enemyOwned >= sector.planetIds.length - 1 && state.planets[pid]?.ownerId === enemyId) {
        val += sector.bonusYield * 0.9;
      }
      sectorCompletionValue.set(pid, val);
    }
  }

  let remainingBudget = aiPlayer.credits;
  const activeFleets = aiPlayer.fleets
    .filter((f) => hasActiveShips(f))
    .sort((a, b) => b.totalValue - a.totalValue || a.index - b.index);

  const fleetOrders = new Map<string, FleetOrder>();
  const claimedMoveTargets = new Set<string>();
  const claimedColonizePlanets = new Set<string>();
  const holdingArtifacts = new Set<string>();
  const fleetCombatPriority = new Map<string, number>();

  // Initialize every fleet with a default hold order
  for (const fleet of aiPlayer.fleets) {
    fleetOrders.set(fleet.id, { fleetId: fleet.id, type: 'hold' });
  }

  // Pass 1: Immediate on-planet high-value actions (Bombard enemy colony, Colonize key planet, Hold Artifact)
  for (const fleet of activeFleets) {
    const currId = fleet.planetId!;
    const currPlanet = state.planets[currId];
    if (!currPlanet) continue;

    // Priority A: Bombard enemy colony we are sitting on!
    if (currPlanet.ownerId === enemyId) {
      fleetOrders.set(fleet.id, { fleetId: fleet.id, type: 'bombard' });
      fleetCombatPriority.set(fleet.id, 95);
      continue;
    }

    // Priority B: Colonize valuable neutral planet we are sitting on
    if (
      currPlanet.ownerId === null &&
      !claimedColonizePlanets.has(currId) &&
      currPlanet.colonizeCost <= remainingBudget
    ) {
      const completesSector = (sectorCompletionValue.get(currId) ?? 0) >= 60;
      const earlyExpansion = state.turn <= 6 && currPlanet.resourceYield >= 30;
      const goodYieldRatio = currPlanet.resourceYield / Math.max(1, currPlanet.colonizeCost) >= 0.7;

      if (completesSector || earlyExpansion || goodYieldRatio) {
        fleetOrders.set(fleet.id, { fleetId: fleet.id, type: 'colonize' });
        claimedColonizePlanets.add(currId);
        remainingBudget -= currPlanet.colonizeCost;
        fleetCombatPriority.set(fleet.id, currPlanet.isArtifact ? 90 : 60);
        if (currPlanet.isArtifact) {
          holdingArtifacts.add(currId);
        }
        continue;
      }
    }

    // Priority C: Hold an Artifact Planet to keep scoring +1 VP/turn!
    if (currPlanet.isArtifact && !holdingArtifacts.has(currId)) {
      fleetOrders.set(fleet.id, { fleetId: fleet.id, type: 'hold' });
      holdingArtifacts.add(currId);
      fleetCombatPriority.set(fleet.id, 100);
      continue;
    }
  }

  // Pass 2: Movement planning for remaining unassigned active fleets
  for (const fleet of activeFleets) {
    const existingOrder = fleetOrders.get(fleet.id)!;
    if (existingOrder.type !== 'hold' || holdingArtifacts.has(fleet.planetId!)) {
      continue;
    }

    const currId = fleet.planetId!;
    const { dist, firstHop } = bfsDistancesFrom(state, currId);

    let bestTargetId: string | null = null;
    let bestScore = -Infinity;

    for (const planet of Object.values(state.planets)) {
      if (planet.id === currId) continue;
      const d = dist.get(planet.id);
      if (d === undefined || d === 0) continue;

      let score = 0;
      const hopId = firstHop.get(planet.id)!;
      const enemyAtTarget = estimateVisibleEnemyStrengthAt(
        visiblePlanets,
        enemyPlayer,
        planet.id,
      );
      const enemyAtHop = estimateVisibleEnemyStrengthAt(
        visiblePlanets,
        enemyPlayer,
        hopId,
      );

      // Artifact planets are top strategic priority
      if (planet.isArtifact) {
        const alreadyHeldByUs =
          holdingArtifacts.has(planet.id) ||
          aiPlayer.fleets.some((f) => f.id !== fleet.id && f.planetId === planet.id && hasActiveShips(f));
        if (!alreadyHeldByUs) {
          score += 135;
          if (enemyAtTarget > 0) {
            score += 20; // Contest enemy-held Artifact!
          }
        } else if (enemyAtTarget > 0) {
          score += 60; // Reinforce contested Artifact
        }
      }

      // Enemy colonies (especially ones completing a sector!) -> push to bombard
      if (planet.ownerId === enemyId) {
        score += 55 + planet.resourceYield * 0.8 + (sectorCompletionValue.get(planet.id) ?? 0);
      }

      // Neutral planets -> expand economy & complete sectors
      if (planet.ownerId === null && !planet.isArtifact) {
        const earlyFactor = state.turn <= 5 ? 1.45 : 0.9;
        score += (planet.resourceYield * 1.4 + (sectorCompletionValue.get(planet.id) ?? 0)) * earlyFactor;
      }

      // Defend own threatened colony
      if (planet.ownerId === aiPlayerId && enemyAtTarget > 0) {
        score += 95;
      }

      // Distance decay
      score /= Math.pow(d, 0.85);

      // Avoid clumping multiple fleets onto the exact same non-contested target
      if (claimedMoveTargets.has(planet.id) && enemyAtTarget === 0) {
        score -= 55;
      }

      // Danger check: avoid suiciding a weak fleet into an overwhelmingly stronger visible enemy
      const expectedOwnStrength = fleet.totalValue + Math.min(remainingBudget, 100);
      if (enemyAtHop > expectedOwnStrength * 1.6 && !planet.isArtifact) {
        score -= 80;
      }

      // Small deterministic jitter to prevent rigid ties
      score += rng.range(0, 3);

      if (score > bestScore) {
        bestScore = score;
        bestTargetId = planet.id;
      }
    }

    if (bestTargetId && bestScore > 10) {
      const nextHop = firstHop.get(bestTargetId)!;
      fleetOrders.set(fleet.id, {
        fleetId: fleet.id,
        type: 'move',
        targetPlanetId: nextHop,
      });
      claimedMoveTargets.add(bestTargetId);
      const targetPlanet = state.planets[bestTargetId];
      const priority =
        targetPlanet?.isArtifact || targetPlanet?.ownerId === enemyId ? 85 : 55;
      fleetCombatPriority.set(fleet.id, priority);
    } else {
      fleetCombatPriority.set(fleet.id, 35);
    }
  }

  // Pass 3: Choose 1-turn horizontal tech research
  const researchTechId = chooseResearchTech(state, aiPlayer, threats, remainingBudget);
  if (researchTechId) {
    remainingBudget -= TECH_TREE[researchTechId].cost;
  }

  // Pass 4: Spend ~100% of remaining non-banking credits on fleet builds!
  const buildTargets = activeFleets
    .slice()
    .sort((a, b) => {
      const pa = fleetCombatPriority.get(a.id) ?? 40;
      const pb = fleetCombatPriority.get(b.id) ?? 40;
      return pb - pa || b.totalValue - a.totalValue || a.index - b.index;
    });

  if (buildTargets.length > 0 && remainingBudget > 0) {
    const cheapestBp = allBlueprints
      .slice()
      .sort((a, b) => a.totalCost - b.totalCost)[0];

    const buildsByFleet = new Map<string, Map<string, number>>();
    for (const f of buildTargets) {
      buildsByFleet.set(f.id, new Map<string, number>());
    }

    let targetCursor = 0;
    let safety = 0;

    while (cheapestBp && remainingBudget >= cheapestBp.totalCost && safety < 120) {
      safety++;

      // Pick best affordable blueprint
      let bestBp: ShipBlueprint | null = null;
      let bestBpScore = -Infinity;

      for (const bp of allBlueprints) {
        if (bp.totalCost > remainingBudget) continue;
        const s = scoreBlueprintForBuilds(bp, threats, remainingBudget) + rng.range(0, 4);
        if (s > bestBpScore) {
          bestBpScore = s;
          bestBp = bp;
        }
      }

      if (!bestBp) break;

      // Concentrate ~70% of builds in top 2 frontline fleets, rest spread
      const poolSize = Math.min(buildTargets.length, targetCursor % 3 === 2 ? buildTargets.length : 2);
      const targetFleet = buildTargets[targetCursor % poolSize];
      targetCursor++;

      const fleetBuilds = buildsByFleet.get(targetFleet.id)!;
      fleetBuilds.set(bestBp.id, (fleetBuilds.get(bestBp.id) ?? 0) + 1);
      remainingBudget -= bestBp.totalCost;
    }

    for (const [fleetId, bpCounts] of buildsByFleet.entries()) {
      if (bpCounts.size === 0) continue;
      const stacks: FleetUnitStack[] = [];
      for (const [blueprintId, count] of bpCounts.entries()) {
        if (count > 0) stacks.push({ blueprintId, count });
      }
      const order = fleetOrders.get(fleetId)!;
      order.builds = stacks;
    }
  }

  // Only include newly designed blueprints that are actually built (or top counter designs)
  const usedBpIds = new Set<string>();
  for (const order of fleetOrders.values()) {
    for (const b of order.builds ?? []) {
      usedBpIds.add(b.blueprintId);
    }
  }
  const filteredNewBlueprints = newBlueprints.filter(
    (bp) => usedBpIds.has(bp.id) || newBlueprints.length <= 2,
  );

  const submission: TurnSubmission = {
    playerId: aiPlayerId,
    turn: state.turn,
    researchTechId,
    newBlueprints: filteredNewBlueprints.length > 0 ? filteredNewBlueprints : undefined,
    fleetOrders: aiPlayer.fleets.map((f) => fleetOrders.get(f.id)!),
  };

  // Sanity guard: ensure submission is always 100% valid
  const check = validateSubmission(state, submission);
  if (!check.valid) {
    // Graceful fallback: keep valid fleet orders without builds/research if something conflicted
    return {
      playerId: aiPlayerId,
      turn: state.turn,
      researchTechId: null,
      fleetOrders: aiPlayer.fleets.map((f) => {
        const ord = fleetOrders.get(f.id);
        if (!ord || !hasActiveShips(f) || countFleetShips(f) <= 0) {
          return { fleetId: f.id, type: 'hold' };
        }
        if (ord.type === 'colonize') {
          return { fleetId: f.id, type: 'hold' };
        }
        return { fleetId: f.id, type: ord.type, targetPlanetId: ord.targetPlanetId };
      }),
    };
  }

  return submission;
}
