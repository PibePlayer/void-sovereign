import { BattleSetup, ShipBlueprint } from '../types';
import { computeBlueprintCost } from './catalog';

export interface SkirmishPreset {
  id: string;
  name: string;
  subtitle: string;
  description: string;
  setup: BattleSetup;
}

function bp(
  id: string,
  name: string,
  factionId: ShipBlueprint['factionId'],
  hullId: ShipBlueprint['hullId'],
  weaponId: ShipBlueprint['weaponId'],
  specialId: ShipBlueprint['specialId'],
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

export const SKIRMISH_PRESETS: SkirmishPreset[] = [
  {
    id: 'preset-showcase-vaelori-klyx',
    name: 'Asedio de Aurelia Prime (Demo Oficial)',
    subtitle: 'Vaelori Ascendancy vs. Klyx Collective — ~420 unidades',
    description:
      'Dreadnaughts Vaelori con escolta Flak y Strikers camuflados chocan contra Factorías Klyx que despliegan un enjambre masivo de drones y arcos disruptores.',
    setup: {
      id: 'demo-aurelia-prime',
      seed: 20261215,
      planetName: 'Aurelia Prime',
      planetColor: '#d99b43',
      nebulaSeed: 7741,
      attacker: {
        side: 'attacker',
        playerName: 'Almirante Vaelori',
        factionId: 'vaelori',
        blueprints: [
          bp('demo-v-dread', 'Solaris Sovereign', 'vaelori', 'dreadnaught', 'beam_lance', 'dispersion_matrix'),
          bp('demo-v-cruiser', 'Luminar Escort', 'vaelori', 'cruiser', 'flak_battery', 'point_defense'),
          bp('demo-v-gunship', 'Aegis Flak Wing', 'vaelori', 'gunship', 'flak_battery', 'overdrive_thrusters'),
          bp('demo-v-striker', 'Phantom Striker', 'vaelori', 'striker', 'pulse_laser', 'cloaking_device'),
        ],
        stacks: [
          { blueprintId: 'demo-v-dread', count: 2 },
          { blueprintId: 'demo-v-cruiser', count: 5 },
          { blueprintId: 'demo-v-gunship', count: 10 },
          { blueprintId: 'demo-v-striker', count: 24 },
        ],
      },
      defender: {
        side: 'defender',
        playerName: 'Mente Colmena Klyx',
        factionId: 'klyx',
        blueprints: [
          bp('demo-k-factory', 'Hive Broodmother', 'klyx', 'factory', 'drone_bay', 'hack_suite'),
          bp('demo-k-battle', 'Chitin Leviathan', 'klyx', 'battleship', 'heavy_torpedo', 'reactive_armor'),
          bp('demo-k-cruiser', 'Synapse Disruptor', 'klyx', 'cruiser', 'disruptor_arc', 'dispersion_matrix'),
          bp('demo-k-striker', 'Locust Interceptor', 'klyx', 'striker', 'disruptor_arc', 'overdrive_thrusters'),
        ],
        stacks: [
          { blueprintId: 'demo-k-factory', count: 3 },
          { blueprintId: 'demo-k-battle', count: 2 },
          { blueprintId: 'demo-k-cruiser', count: 4 },
          { blueprintId: 'demo-k-striker', count: 18 },
        ],
      },
    },
  },
  {
    id: 'preset-titan-clash',
    name: 'Choque de Titanes (Ironclad vs Vaelori)',
    subtitle: 'Dreadnaughts y Artillería de Riel contra Escudos y Camuflaje',
    description:
      'Batalla pesada de buques capitales donde el fuego de artillería a larga distancia intenta quebrar una formación Vaelori protegida por Matrices de Dispersión.',
    setup: {
      id: 'demo-titan-clash',
      seed: 904211,
      planetName: 'Kaelen Foundry',
      planetColor: '#b45309',
      nebulaSeed: 3120,
      attacker: {
        side: 'attacker',
        playerName: 'Ironclad 7th Fleet',
        factionId: 'ironclad',
        blueprints: [
          bp('tc-i-dread', 'Hammer of Sol', 'ironclad', 'dreadnaught', 'rail_artillery', 'reactive_armor'),
          bp('tc-i-battle', 'Valkyrie Torpedo BB', 'ironclad', 'battleship', 'heavy_torpedo', 'point_defense'),
          bp('tc-i-art', 'Longbow Siege', 'ironclad', 'artillery', 'rail_artillery', 'none'),
          bp('tc-i-gun', 'Bulwark Flak', 'ironclad', 'gunship', 'flak_battery', 'reactive_armor'),
        ],
        stacks: [
          { blueprintId: 'tc-i-dread', count: 2 },
          { blueprintId: 'tc-i-battle', count: 3 },
          { blueprintId: 'tc-i-art', count: 4 },
          { blueprintId: 'tc-i-gun', count: 8 },
        ],
      },
      defender: {
        side: 'defender',
        playerName: 'Vaelori High Guard',
        factionId: 'vaelori',
        blueprints: [
          bp('tc-v-dread', 'Archon Bastion', 'vaelori', 'dreadnaught', 'beam_lance', 'dispersion_matrix'),
          bp('tc-v-battle', 'Seraphim Cruiser', 'vaelori', 'battleship', 'plasma_cannon', 'dispersion_matrix'),
          bp('tc-v-striker', 'Shadow Fang', 'vaelori', 'striker', 'pulse_laser', 'cloaking_device'),
        ],
        stacks: [
          { blueprintId: 'tc-v-dread', count: 2 },
          { blueprintId: 'tc-v-battle', count: 4 },
          { blueprintId: 'tc-v-striker', count: 32 },
        ],
      },
    },
  },
  {
    id: 'preset-mega-swarm',
    name: 'Marea Infinita (1,000+ Naves y Drones)',
    subtitle: 'Ironclad Flak Wall vs. Enjambre Colmena Klyx',
    description:
      'Prueba extrema del motor 3D con GPU Instancing: 8 Factorías Klyx lanzan casi 900 drones simultáneos contra una muralla de Gunships Flak y acorazados.',
    setup: {
      id: 'demo-mega-swarm',
      seed: 551822,
      planetName: 'Obsidian Rift',
      planetColor: '#0d9488',
      nebulaSeed: 8824,
      attacker: {
        side: 'attacker',
        playerName: 'Ironclad Citadel Wall',
        factionId: 'ironclad',
        blueprints: [
          bp('ms-i-dread', 'Bastion Dreadnaught', 'ironclad', 'dreadnaught', 'flak_battery', 'reactive_armor'),
          bp('ms-i-gun', 'Hurricane Flak', 'ironclad', 'gunship', 'flak_battery', 'point_defense'),
          bp('ms-i-cruiser', 'Anvil Plasma Cruiser', 'ironclad', 'cruiser', 'plasma_cannon', 'reactive_armor'),
        ],
        stacks: [
          { blueprintId: 'ms-i-dread', count: 2 },
          { blueprintId: 'ms-i-gun', count: 18 },
          { blueprintId: 'ms-i-cruiser', count: 8 },
        ],
      },
      defender: {
        side: 'defender',
        playerName: 'Klyx Overmind Swarm',
        factionId: 'klyx',
        blueprints: [
          bp('ms-k-factory', 'Omega Brood Hive', 'klyx', 'factory', 'drone_bay', 'dispersion_matrix'),
          bp('ms-k-striker', 'Mite Striker', 'klyx', 'striker', 'pulse_laser', 'overdrive_thrusters'),
        ],
        stacks: [
          { blueprintId: 'ms-k-factory', count: 7 },
          { blueprintId: 'ms-k-striker', count: 35 },
        ],
      },
    },
  },
];
