export type PlayerId = 'p1' | 'p2';
export type BattleSide = 'attacker' | 'defender';
export type FactionId = 'vaelori' | 'ironclad' | 'klyx';

export type HullId =
  | 'striker'
  | 'gunship'
  | 'cruiser'
  | 'artillery'
  | 'battleship'
  | 'dreadnaught'
  | 'factory';

export type WeaponId =
  | 'pulse_laser'
  | 'flak_battery'
  | 'heavy_torpedo'
  | 'beam_lance'
  | 'rail_artillery'
  | 'plasma_cannon'
  | 'drone_bay'
  | 'disruptor_arc';

export type SpecialId =
  | 'none'
  | 'cloaking_device'
  | 'dispersion_matrix'
  | 'point_defense'
  | 'reactive_armor'
  | 'hack_suite'
  | 'overdrive_thrusters';

export type TechId =
  | 'tech_gunship'
  | 'tech_cruiser'
  | 'tech_artillery'
  | 'tech_battleship'
  | 'tech_dreadnaught'
  | 'tech_factory'
  | 'tech_flak'
  | 'tech_torpedo'
  | 'tech_beam'
  | 'tech_rail'
  | 'tech_plasma'
  | 'tech_disruptor'
  | 'tech_cloak'
  | 'tech_dispersion'
  | 'tech_point_defense'
  | 'tech_reactive_armor'
  | 'tech_hack_suite'
  | 'tech_overdrive';

export type HullClassTag = 'light' | 'medium' | 'heavy' | 'capital' | 'carrier';

export interface FactionDef {
  id: FactionId;
  name: string;
  shortName: string;
  tagline: string;
  description: string;
  archetypeAnalog: string;
  primaryColor: string;
  secondaryColor: string;
  accentColor: string;
  hpMultiplier: number;
  shieldMultiplier: number;
  speedMultiplier: number;
  droneSwarmMultiplier: number;
  availableTechs: TechId[];
  starterTechs: TechId[];
}

export interface HullDef {
  id: HullId;
  name: string;
  roleTitle: string;
  guidance: string;
  hullClass: HullClassTag;
  cost: number;
  baseHp: number;
  baseShield: number;
  speed: number;
  turnRate: number;
  evasion: number;
  radius: number;
  weaponMultiplier: number;
  droneCapacity: number;
  allowedWeapons: WeaponId[];
  allowedSpecials: SpecialId[];
  strongAgainst: string[];
  weakAgainst: string[];
  requiredTech: TechId | null;
}

export type WeaponVisualStyle =
  | 'laser'
  | 'flak'
  | 'torpedo'
  | 'beam'
  | 'rail'
  | 'plasma'
  | 'drone'
  | 'arc';

export interface WeaponDef {
  id: WeaponId;
  name: string;
  guidance: string;
  damage: number;
  cooldown: number;
  range: number;
  aoeRadius: number;
  aoeMaxTargets: number;
  trackingBonus: number;
  antiCapitalBonus: number;
  shieldPenetration: number;
  cost: number;
  visualStyle: WeaponVisualStyle;
  strongAgainst: string[];
  weakAgainst: string[];
  requiredTech: TechId | null;
}

export interface SpecialDef {
  id: SpecialId;
  name: string;
  guidance: string;
  cost: number;
  hpBonusPct: number;
  shieldBonusPct: number;
  speedBonusPct: number;
  evasionBonus: number;
  damageCapPerHit: number | null;
  cloakDurationSec: number;
  pointDefenseRate: number;
  hackCooldownSec: number;
  strongAgainst: string[];
  weakAgainst: string[];
  requiredTech: TechId | null;
}

export interface TechDef {
  id: TechId;
  name: string;
  category: 'hull' | 'weapon' | 'special';
  cost: number;
  description: string;
  countersHint: string;
  unlocksId: HullId | WeaponId | SpecialId;
}

export interface ShipBlueprint {
  id: string;
  name: string;
  factionId: FactionId;
  hullId: HullId;
  weaponId: WeaponId;
  specialId: SpecialId;
  totalCost: number;
}

export interface FleetUnitStack {
  blueprintId: string;
  count: number;
}

export interface Fleet {
  id: string;
  ownerId: PlayerId;
  index: number;
  name: string;
  planetId: string | null;
  units: FleetUnitStack[];
  totalValue: number;
  respawnCooldown: number;
}

export interface Planet {
  id: string;
  name: string;
  x: number;
  y: number;
  sectorId: string;
  resourceYield: number;
  colonizeCost: number;
  isArtifact: boolean;
  vpPerTurn: number;
  ownerId: PlayerId | null;
  color: string;
  size: number;
  neighbors: string[];
}

export interface Sector {
  id: string;
  name: string;
  planetIds: string[];
  bonusYield: number;
  color: string;
}

export interface StarMapDef {
  id: string;
  name: string;
  description: string;
  recommendedDuration: string;
  planets: Omit<Planet, 'ownerId'>[];
  sectors: Sector[];
  p1StartPlanetId: string;
  p2StartPlanetId: string;
  p1InitialColonies: string[];
  p2InitialColonies: string[];
}

export type FleetOrderType = 'hold' | 'move' | 'colonize' | 'bombard';

export interface FleetOrder {
  fleetId: string;
  type: FleetOrderType;
  targetPlanetId?: string;
  builds?: FleetUnitStack[];
}

export interface TurnSubmission {
  playerId: PlayerId;
  turn: number;
  researchTechId?: TechId | null;
  newBlueprints?: ShipBlueprint[];
  fleetOrders: FleetOrder[];
}

export interface EnemyIntelMemory {
  fleetId: string;
  turnObserved: number;
  blueprints: ShipBlueprint[];
  estimatedStacks: FleetUnitStack[];
}

export interface BattleFleetSpec {
  side: BattleSide;
  playerName: string;
  factionId: FactionId;
  blueprints: ShipBlueprint[];
  stacks: FleetUnitStack[];
}

export interface BattleSetup {
  id: string;
  seed: number;
  planetName: string;
  planetColor: string;
  nebulaSeed: number;
  attacker: BattleFleetSpec;
  defender: BattleFleetSpec;
}

export interface BattleEntityMeta {
  id: string;
  side: BattleSide;
  factionId: FactionId;
  blueprintId: string;
  blueprintName: string;
  hullId: HullId;
  weaponId: WeaponId;
  specialId: SpecialId;
  isDrone: boolean;
  squadronSize: number;
  maxHp: number;
  maxShield: number;
  cost: number;
  radius: number;
  spawnTime: number;
  deathTime: number | null;
  killedById: string | null;
  killedByName: string | null;
  deathReason: string | null;
  totalDamageDealt: number;
  kills: number;
}

export interface EntityFrameState {
  entityIndex: number;
  x: number;
  y: number;
  z: number;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  hp: number;
  shield: number;
  targetId: string | null;
  cloaked: boolean;
  hacked: boolean;
  alive: boolean;
}

export interface BattleSnapshot {
  time: number;
  entities: EntityFrameState[];
}

export type BattleEventType =
  | 'warp_in'
  | 'drone_launch'
  | 'first_contact'
  | 'cloak_reveal'
  | 'hack_pulse'
  | 'weapon_fire'
  | 'flak_burst'
  | 'shield_hit'
  | 'ship_destroyed'
  | 'capital_destroyed'
  | 'battle_end';

export interface BattleEvent {
  id: string;
  time: number;
  type: BattleEventType;
  actorId?: string;
  targetId?: string;
  position: [number, number, number];
  targetPosition?: [number, number, number];
  weaponId?: WeaponId;
  damage?: number;
  side?: BattleSide;
  label?: string;
}

export interface SideBattleStats {
  initialShips: number;
  survivingShips: number;
  initialCost: number;
  survivingCost: number;
  dronesLaunched: number;
  damageDealt: number;
  survivingStacks: FleetUnitStack[];
}

export interface BattleStatsSummary {
  attacker: SideBattleStats;
  defender: SideBattleStats;
  mvpEntityId: string | null;
  mvpName: string | null;
  mvpDamage: number;
  mvpKills: number;
}

export type ShipSectionId =
  | 'bow'
  | 'core'
  | 'port'
  | 'starboard'
  | 'bridge'
  | 'engines';

export interface HullHitRecord {
  id: string;
  time: number;
  entityId: string;
  attackerId?: string;
  weaponId: WeaponId;
  damage: number;
  shieldAbsorbed: boolean;
  /** Exact 3D hit coordinate in target ship's local space (+Z nose, +Y dorsal, +X port/starboard) */
  localPos: [number, number, number];
  /** Outward surface normal in target ship's local space */
  localNormal: [number, number, number];
  /** Normalized incoming impact direction in world space (from attacker -> target) */
  impactDirWorld: [number, number, number];
  /** Structural hull section struck */
  section: ShipSectionId;
  /** True if this exact hit destroyed the ship */
  isKillingBlow: boolean;
  /** Excess damage / maxHp ratio on killing blow (drives breakup violence & secondary reactor rupture!) */
  overkillRatio: number;
  /** Target linear velocity at impact moment (for real zero-G momentum inheritance on fracture!) */
  targetVelocity?: [number, number, number];
  /** Target angular velocity [wx, wy, wz] rad/s at impact moment */
  targetAngularVel?: [number, number, number];
}

export interface BattleLog {
  id: string;
  seed: number;
  setup: BattleSetup;
  duration: number;
  tickRate: number;
  winner: 'attacker' | 'defender' | 'draw';
  entities: BattleEntityMeta[];
  snapshots: BattleSnapshot[];
  events: BattleEvent[];
  hullHits?: HullHitRecord[];
  summary: BattleStatsSummary;
}

export type CameraShotType =
  | 'establishing'
  | 'tracking'
  | 'hero_dreadnaught'
  | 'dogfight_chase'
  | 'slowmo_kill'
  | 'aftermath_orbit'
  | 'warp_arrival'
  | 'bow_flyby'
  | 'over_shoulder'
  | 'whip_pan'
  | 'swarm_dive'
  | 'capital_broadside';

export interface CameraShot {
  id: string;
  startTime: number;
  endTime: number;
  act: 1 | 2 | 3;
  shotType: CameraShotType;
  focusEntityId?: string;
  secondaryEntityId?: string;
  anchorPos?: [number, number, number];
  offset: [number, number, number];
  endOffset?: [number, number, number];
  fov: number;
  endFov?: number;
  rollDeg?: number;
  endRollDeg?: number;
  shakeIntensity?: number;
  lookOffset?: [number, number, number];
  whipToEntityId?: string;
  whipTime?: number;
  slowMoFactor: number;
  caption: string;
}

export interface TimelineBeat {
  time: number;
  label: string;
  severity: 'info' | 'tactical' | 'critical';
  eventType: BattleEventType;
}

export interface CameraScript {
  shots: CameraShot[];
  beats: TimelineBeat[];
  totalDuration: number;
}

export interface ProjectedShipMarker {
  entityId: string;
  side: BattleSide;
  blueprintName: string;
  hullId: HullId;
  isDrone: boolean;
  screenX: number;
  screenY: number;
  boxSize: number;
  visible: boolean;
  alive: boolean;
  hpPct: number;
  shieldPct: number;
  cloaked: boolean;
  hacked: boolean;
  targetScreenX?: number;
  targetScreenY?: number;
  targetEntityId?: string;
  damageDealt: number;
  kills: number;
}

export interface BattleReportSummary {
  id: string;
  turn: number;
  planetId: string;
  planetName: string;
  attackerId: PlayerId;
  defenderId: PlayerId;
  attackerValueBefore: number;
  defenderValueBefore: number;
  attackerValueAfter: number;
  defenderValueAfter: number;
  winner: 'attacker' | 'defender' | 'draw';
  battleSetup: BattleSetup;
  battleLog?: BattleLog;
}

export interface PlayerState {
  id: PlayerId;
  name: string;
  factionId: FactionId;
  isAi: boolean;
  victoryPoints: number;
  credits: number;
  unlockedTechs: TechId[];
  researchingTechId: TechId | null;
  blueprints: ShipBlueprint[];
  fleets: Fleet[];
  enemyIntel: Record<string, EnemyIntelMemory>;
}

export interface GameState {
  matchId: string;
  mapId: string;
  turn: number;
  vpToWin: number;
  mode: 'ai' | 'hotseat' | 'online';
  seed: number;
  planets: Record<string, Planet>;
  sectors: Sector[];
  players: Record<PlayerId, PlayerState>;
  battleReports: BattleReportSummary[];
  winner: PlayerId | 'draw' | null;
  winReason: string | null;
  turnLog: string[];
}

export interface TurnResolutionResult {
  nextState: GameState;
  newBattles: BattleReportSummary[];
  eventsLog: string[];
}

export interface AcademyChallenge {
  id: string;
  number: number;
  title: string;
  subtitle: string;
  briefing: string;
  tacticalHint: string;
  playerFactionId: FactionId;
  budget: number;
  unlockedTechs: TechId[];
  enemyFleet: BattleFleetSpec;
  starThresholds: {
    twoStarMinRemainingPct: number;
    threeStarMinRemainingPct: number;
  };
}

export type GraphicsQuality = 'low' | 'medium' | 'ultra';

export interface AppSettings {
  masterVolume: number;
  musicVolume: number;
  sfxVolume: number;
  graphicsQuality: GraphicsQuality;
  showLetterbox: boolean;
  autoScanOnPause: boolean;
}
