import {
  AcademyChallenge,
  BattleLog,
  FactionId,
  HullId,
  ShipBlueprint,
  SpecialId,
  WeaponId,
} from '../types';
import { computeBlueprintCost } from './catalog';

function makeBlueprint(
  id: string,
  name: string,
  factionId: FactionId,
  hullId: HullId,
  weaponId: WeaponId,
  specialId: SpecialId,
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

export const ACADEMY_CHALLENGES: AcademyChallenge[] = [
  {
    id: 'academy-01-strikers-vs-artillery',
    number: 1,
    title: '1. Cazas contra Artillería',
    subtitle: 'Strikers evasivos vs. Fragatas de Artillería pesada',
    briefing:
      'Una batería Ironclad de fragatas Artillery bombardea el sector desde gran distancia. Sus cañones de riel tienen baja puntería contra blancos ágiles.',
    tacticalHint:
      'Despliega un escuadrón numeroso de Strikers con Pulse Laser (u Overdrive Thrusters) para esquivar los disparos pesados y destruir las fragatas de cerca.',
    playerFactionId: 'ironclad',
    budget: 340,
    unlockedTechs: ['tech_gunship', 'tech_cruiser', 'tech_overdrive'],
    enemyFleet: {
      side: 'defender',
      playerName: 'Batería Ironclad',
      factionId: 'ironclad',
      blueprints: [
        makeBlueprint(
          'ac01-e-art',
          'Longbow Artillery',
          'ironclad',
          'artillery',
          'rail_artillery',
          'none',
        ),
      ],
      stacks: [{ blueprintId: 'ac01-e-art', count: 3 }],
    },
    starThresholds: {
      twoStarMinRemainingPct: 0.45,
      threeStarMinRemainingPct: 0.72,
    },
  },
  {
    id: 'academy-02-flak-vs-drones',
    number: 2,
    title: '2. Cortina Flak Anti-Enjambre',
    subtitle: 'Flak Gunships vs. Factorías de Drones Klyx',
    briefing:
      'La mente colmena Klyx ha desplegado naves Factoría que liberan cientos de drones ligeros al inicio del combate.',
    tacticalHint:
      'Equipa Flak Gunships con Flak Battery: cada detonación en área borra hasta 14 drones o Strikers simultáneamente.',
    playerFactionId: 'ironclad',
    budget: 460,
    unlockedTechs: ['tech_gunship', 'tech_cruiser', 'tech_flak', 'tech_plasma'],
    enemyFleet: {
      side: 'defender',
      playerName: 'Colmena Klyx',
      factionId: 'klyx',
      blueprints: [
        makeBlueprint(
          'ac02-e-fac',
          'Brood Factory',
          'klyx',
          'factory',
          'drone_bay',
          'none',
        ),
        makeBlueprint(
          'ac02-e-str',
          'Mantis Striker',
          'klyx',
          'striker',
          'pulse_laser',
          'none',
        ),
      ],
      stacks: [
        { blueprintId: 'ac02-e-fac', count: 2 },
        { blueprintId: 'ac02-e-str', count: 6 },
      ],
    },
    starThresholds: {
      twoStarMinRemainingPct: 0.45,
      threeStarMinRemainingPct: 0.7,
    },
  },
  {
    id: 'academy-03-cloaked-strikers-vs-rail',
    number: 3,
    title: '3. Emboscada Fantasma',
    subtitle: 'Strikers Camuflados vs. Línea de Rail Artillery',
    briefing:
      'Una formación Ironclad combina Artillería de Riel con un Battleship francotirador. Cualquier acercamiento frontal será aniquilado antes de entrar en rango.',
    tacticalHint:
      'Usa Strikers Vaelori con Cloaking Device: permanecen invisibles durante la aproximación y revelan su ataque a quemarropa sobre la artillería.',
    playerFactionId: 'vaelori',
    budget: 520,
    unlockedTechs: ['tech_gunship', 'tech_cruiser', 'tech_plasma', 'tech_cloak', 'tech_overdrive'],
    enemyFleet: {
      side: 'defender',
      playerName: 'División de Asedio Ironclad',
      factionId: 'ironclad',
      blueprints: [
        makeBlueprint(
          'ac03-e-art',
          'Siege Rail Frigate',
          'ironclad',
          'artillery',
          'rail_artillery',
          'none',
        ),
        makeBlueprint(
          'ac03-e-bb',
          'Hammer Rail BB',
          'ironclad',
          'battleship',
          'rail_artillery',
          'none',
        ),
      ],
      stacks: [
        { blueprintId: 'ac03-e-art', count: 3 },
        { blueprintId: 'ac03-e-bb', count: 1 },
      ],
    },
    starThresholds: {
      twoStarMinRemainingPct: 0.42,
      threeStarMinRemainingPct: 0.68,
    },
  },
  {
    id: 'academy-04-dispersion-vs-torpedoes',
    number: 4,
    title: '4. Escudo de Dispersión',
    subtitle: 'Dispersion Matrix vs. Bombardeo de Torpedos Pesados',
    briefing:
      'Cruceros y un Battleship Ironclad cargan Heavy Torpedoes capaces de partir cascos estándar en dos salvas.',
    tacticalHint:
      'Equipa Cruisers o Battleships Vaelori con Dispersion Matrix: limita el daño máximo por impacto a 48 puntos, anulando la pegada brutal de los torpedos.',
    playerFactionId: 'vaelori',
    budget: 620,
    unlockedTechs: [
      'tech_gunship',
      'tech_cruiser',
      'tech_battleship',
      'tech_beam',
      'tech_plasma',
      'tech_dispersion',
    ],
    enemyFleet: {
      side: 'defender',
      playerName: 'Flota Torpedera Ironclad',
      factionId: 'ironclad',
      blueprints: [
        makeBlueprint(
          'ac04-e-bb',
          'Broadsword Torpedo BB',
          'ironclad',
          'battleship',
          'heavy_torpedo',
          'none',
        ),
        makeBlueprint(
          'ac04-e-cr',
          'Harpoon Cruiser',
          'ironclad',
          'cruiser',
          'heavy_torpedo',
          'none',
        ),
      ],
      stacks: [
        { blueprintId: 'ac04-e-bb', count: 1 },
        { blueprintId: 'ac04-e-cr', count: 4 },
      ],
    },
    starThresholds: {
      twoStarMinRemainingPct: 0.42,
      threeStarMinRemainingPct: 0.68,
    },
  },
  {
    id: 'academy-05-pulse-vs-dispersion',
    number: 5,
    title: '5. Cadencia contra Dispersión',
    subtitle: 'Pulse Lasers de alta cadencia vs. Dispersion Matrix Vaelori',
    briefing:
      'El rival Vaelori ha equipado Dispersion Matrix en toda su línea pesada para anular armas lentas de alto impacto.',
    tacticalHint:
      'Evita torpedos y cañones de riel: usa armas rápidas como Pulse Laser o Plasma Cannon sobre Cruisers con Reactive Armor para superar la matriz por volumen de impactos.',
    playerFactionId: 'ironclad',
    budget: 640,
    unlockedTechs: [
      'tech_gunship',
      'tech_cruiser',
      'tech_battleship',
      'tech_plasma',
      'tech_torpedo',
      'tech_reactive_armor',
      'tech_overdrive',
    ],
    enemyFleet: {
      side: 'defender',
      playerName: 'Guardia de Dispersión Vaelori',
      factionId: 'vaelori',
      blueprints: [
        makeBlueprint(
          'ac05-e-bb',
          'Prism Battleship',
          'vaelori',
          'battleship',
          'beam_lance',
          'dispersion_matrix',
        ),
        makeBlueprint(
          'ac05-e-cr',
          'Refractor Cruiser',
          'vaelori',
          'cruiser',
          'beam_lance',
          'dispersion_matrix',
        ),
      ],
      stacks: [
        { blueprintId: 'ac05-e-bb', count: 1 },
        { blueprintId: 'ac05-e-cr', count: 3 },
      ],
    },
    starThresholds: {
      twoStarMinRemainingPct: 0.4,
      threeStarMinRemainingPct: 0.66,
    },
  },
  {
    id: 'academy-06-point-defense-vs-dreadnaught',
    number: 6,
    title: '6. Red de Defensa Puntual',
    subtitle: 'Point Defense Grid vs. Dreadnaught Torpedero',
    briefing:
      'Un colosal Dreadnaught Ironclad equipado con Heavy Torpedoes avanza respaldado por escoltas torpederos.',
    tacticalHint:
      'Combina Point Defense Grid para interceptar el 45% de los torpedos con fuego concentrado de torpedos/plasma o enjambres rápidos.',
    playerFactionId: 'ironclad',
    budget: 760,
    unlockedTechs: [
      'tech_gunship',
      'tech_cruiser',
      'tech_battleship',
      'tech_plasma',
      'tech_torpedo',
      'tech_point_defense',
      'tech_reactive_armor',
    ],
    enemyFleet: {
      side: 'defender',
      playerName: 'Titán Torpedero',
      factionId: 'ironclad',
      blueprints: [
        makeBlueprint(
          'ac06-e-dr',
          'Leviathan Torpedo Dread',
          'ironclad',
          'dreadnaught',
          'heavy_torpedo',
          'none',
        ),
        makeBlueprint(
          'ac06-e-cr',
          'Salvo Cruiser',
          'ironclad',
          'cruiser',
          'heavy_torpedo',
          'none',
        ),
      ],
      stacks: [
        { blueprintId: 'ac06-e-dr', count: 1 },
        { blueprintId: 'ac06-e-cr', count: 3 },
      ],
    },
    starThresholds: {
      twoStarMinRemainingPct: 0.4,
      threeStarMinRemainingPct: 0.65,
    },
  },
  {
    id: 'academy-07-hack-suite-vs-vaelori',
    number: 7,
    title: '7. Sabotaje EMP y Bombarderos',
    subtitle: 'Cyber Hack Suite + Torpedos vs. Escudos Vaelori',
    briefing:
      'Un Dreadnaught Vaelori protegido por escudos reforzados y escolta pesada resiste cualquier asalto convencional.',
    tacticalHint:
      'Equipa unidades Klyx con Cyber Hack Suite para apagar periódicamente sus sistemas y remata con Heavy Torpedoes o Disruptor Arcs.',
    playerFactionId: 'klyx',
    budget: 780,
    unlockedTechs: [
      'tech_gunship',
      'tech_cruiser',
      'tech_battleship',
      'tech_factory',
      'tech_torpedo',
      'tech_disruptor',
      'tech_hack_suite',
    ],
    enemyFleet: {
      side: 'defender',
      playerName: 'Bastión Escudado Vaelori',
      factionId: 'vaelori',
      blueprints: [
        makeBlueprint(
          'ac07-e-dr',
          'Sovereign Aegis',
          'vaelori',
          'dreadnaught',
          'beam_lance',
          'dispersion_matrix',
        ),
        makeBlueprint(
          'ac07-e-cr',
          'Luminar Guard',
          'vaelori',
          'cruiser',
          'plasma_cannon',
          'none',
        ),
      ],
      stacks: [
        { blueprintId: 'ac07-e-dr', count: 1 },
        { blueprintId: 'ac07-e-cr', count: 3 },
      ],
    },
    starThresholds: {
      twoStarMinRemainingPct: 0.38,
      threeStarMinRemainingPct: 0.64,
    },
  },
  {
    id: 'academy-08-combined-arms',
    number: 8,
    title: '8. Vanguardia de Armas Combinadas',
    subtitle: 'Composición equilibrada contra flota mixta Vaelori',
    briefing:
      'El enemigo combina Strikers rápidos, Cruisers de Beam Lance y un Battleship capital. Una flota monotemática será explotada.',
    tacticalHint:
      'Integra Flak Gunships para limpiar sus Strikers, Cruisers con Plasma/Reactive Armor en primera línea y Artillería o Battleships atrás.',
    playerFactionId: 'ironclad',
    budget: 920,
    unlockedTechs: [
      'tech_gunship',
      'tech_cruiser',
      'tech_artillery',
      'tech_battleship',
      'tech_flak',
      'tech_plasma',
      'tech_torpedo',
      'tech_rail',
      'tech_point_defense',
      'tech_reactive_armor',
    ],
    enemyFleet: {
      side: 'defender',
      playerName: 'Escuadra Combinada Vaelori',
      factionId: 'vaelori',
      blueprints: [
        makeBlueprint(
          'ac08-e-bb',
          'Archon Flagship',
          'vaelori',
          'battleship',
          'beam_lance',
          'dispersion_matrix',
        ),
        makeBlueprint(
          'ac08-e-cr',
          'Astral Lance',
          'vaelori',
          'cruiser',
          'beam_lance',
          'none',
        ),
        makeBlueprint(
          'ac08-e-str',
          'Solaris Wing',
          'vaelori',
          'striker',
          'pulse_laser',
          'cloaking_device',
        ),
      ],
      stacks: [
        { blueprintId: 'ac08-e-bb', count: 1 },
        { blueprintId: 'ac08-e-cr', count: 4 },
        { blueprintId: 'ac08-e-str', count: 14 },
      ],
    },
    starThresholds: {
      twoStarMinRemainingPct: 0.38,
      threeStarMinRemainingPct: 0.62,
    },
  },
  {
    id: 'academy-09-swarm-saturation',
    number: 9,
    title: '9. Saturación de Enjambre',
    subtitle: 'Drone Factories Klyx vs. Capitales Ironclad sin escolta Flak',
    briefing:
      'Ironclad ha desplegado una formación pesada de Dreadnaught y Artillería sin cobertura antiaérea Flak.',
    tacticalHint:
      'Despliega múltiples Drone Factories Klyx junto a Strikers con Overdrive: cientos de drones saturarán sus armas lentas antes de que puedan recargar.',
    playerFactionId: 'klyx',
    budget: 960,
    unlockedTechs: [
      'tech_gunship',
      'tech_cruiser',
      'tech_factory',
      'tech_disruptor',
      'tech_torpedo',
      'tech_hack_suite',
      'tech_overdrive',
    ],
    enemyFleet: {
      side: 'defender',
      playerName: 'Martillo Pesado Ironclad',
      factionId: 'ironclad',
      blueprints: [
        makeBlueprint(
          'ac09-e-dr',
          'Titan Siege Dread',
          'ironclad',
          'dreadnaught',
          'rail_artillery',
          'reactive_armor',
        ),
        makeBlueprint(
          'ac09-e-art',
          'Howitzer Frigate',
          'ironclad',
          'artillery',
          'rail_artillery',
          'none',
        ),
        makeBlueprint(
          'ac09-e-bb',
          'Goliath Torpedo BB',
          'ironclad',
          'battleship',
          'heavy_torpedo',
          'none',
        ),
      ],
      stacks: [
        { blueprintId: 'ac09-e-dr', count: 1 },
        { blueprintId: 'ac09-e-bb', count: 1 },
        { blueprintId: 'ac09-e-art', count: 3 },
      ],
    },
    starThresholds: {
      twoStarMinRemainingPct: 0.38,
      threeStarMinRemainingPct: 0.62,
    },
  },
  {
    id: 'academy-10-klyx-disruptors-vs-vaelori',
    number: 10,
    title: '10. Tormenta Disruptora',
    subtitle: 'Disruptor Arcs + EMP Klyx vs. Flota Capital Vaelori',
    briefing:
      'Dos Battleships y escoltas Vaelori dependen de su bonificación del +35% de escudos y cañones Flak contra drones.',
    tacticalHint:
      'Los drones puros caerán ante su Flak; apoya tu fuerza con Cruisers y Battleships Klyx armados con Disruptor Arc, Beam Lance y Cyber Hack Suite para colapsar sus escudos.',
    playerFactionId: 'klyx',
    budget: 1120,
    unlockedTechs: [
      'tech_gunship',
      'tech_cruiser',
      'tech_battleship',
      'tech_factory',
      'tech_flak',
      'tech_beam',
      'tech_torpedo',
      'tech_disruptor',
      'tech_dispersion',
      'tech_hack_suite',
    ],
    enemyFleet: {
      side: 'defender',
      playerName: 'Armada Escudada Vaelori',
      factionId: 'vaelori',
      blueprints: [
        makeBlueprint(
          'ac10-e-bb',
          'Seraphim Battleship',
          'vaelori',
          'battleship',
          'beam_lance',
          'dispersion_matrix',
        ),
        makeBlueprint(
          'ac10-e-cr',
          'Aegis Flak Cruiser',
          'vaelori',
          'cruiser',
          'flak_battery',
          'point_defense',
        ),
        makeBlueprint(
          'ac10-e-gun',
          'Halo Flak Wing',
          'vaelori',
          'gunship',
          'flak_battery',
          'none',
        ),
      ],
      stacks: [
        { blueprintId: 'ac10-e-bb', count: 2 },
        { blueprintId: 'ac10-e-cr', count: 3 },
        { blueprintId: 'ac10-e-gun', count: 6 },
      ],
    },
    starThresholds: {
      twoStarMinRemainingPct: 0.36,
      threeStarMinRemainingPct: 0.6,
    },
  },
  {
    id: 'academy-11-multi-fleet-counter',
    number: 11,
    title: '11. Rompecabezas Multi-Amenaza',
    subtitle: 'Neutraliza Enjambre, Hackeo y Torpedos en una sola batalla',
    briefing:
      'La Colmena Klyx combina 3 Factorías de drones, Battleships torpederos y Cruisers con Cyber Hack Suite.',
    tacticalHint:
      'Diseña tres roles complementarios Vaelori: Flak Gunships para barrer los drones, Cruisers/Battleships con Dispersion Matrix contra los torpedos y Beam/Plasma para hundir las Factorías.',
    playerFactionId: 'vaelori',
    budget: 1300,
    unlockedTechs: [
      'tech_gunship',
      'tech_cruiser',
      'tech_artillery',
      'tech_battleship',
      'tech_dreadnaught',
      'tech_flak',
      'tech_beam',
      'tech_plasma',
      'tech_disruptor',
      'tech_cloak',
      'tech_dispersion',
      'tech_point_defense',
      'tech_overdrive',
    ],
    enemyFleet: {
      side: 'defender',
      playerName: 'Mente Suprema Klyx',
      factionId: 'klyx',
      blueprints: [
        makeBlueprint(
          'ac11-e-fac',
          'Hive Broodmother',
          'klyx',
          'factory',
          'drone_bay',
          'dispersion_matrix',
        ),
        makeBlueprint(
          'ac11-e-bb',
          'Chitin Torpedo BB',
          'klyx',
          'battleship',
          'heavy_torpedo',
          'none',
        ),
        makeBlueprint(
          'ac11-e-cr',
          'Synapse Hacker',
          'klyx',
          'cruiser',
          'disruptor_arc',
          'hack_suite',
        ),
      ],
      stacks: [
        { blueprintId: 'ac11-e-fac', count: 3 },
        { blueprintId: 'ac11-e-bb', count: 2 },
        { blueprintId: 'ac11-e-cr', count: 4 },
      ],
    },
    starThresholds: {
      twoStarMinRemainingPct: 0.35,
      threeStarMinRemainingPct: 0.58,
    },
  },
  {
    id: 'academy-12-admirals-trial',
    number: 12,
    title: '12. Prueba Final del Almirante',
    subtitle: 'Asalto total contra la Gran Armada Ironclad',
    briefing:
      'El desafío definitivo: dos Dreadnaughts Ironclad, Artillería de Riel, Battleships torpederos y pantalla Flak protegen el núcleo galáctico.',
    tacticalHint:
      'Despliega tu flota maestra Vaelori con Dispersion Matrix en tus capitales, Strikers camuflados para silenciar la Artillería y fuego concentrado de Beam/Plasma.',
    playerFactionId: 'vaelori',
    budget: 1650,
    unlockedTechs: [
      'tech_gunship',
      'tech_cruiser',
      'tech_artillery',
      'tech_battleship',
      'tech_dreadnaught',
      'tech_flak',
      'tech_beam',
      'tech_plasma',
      'tech_disruptor',
      'tech_cloak',
      'tech_dispersion',
      'tech_point_defense',
      'tech_overdrive',
    ],
    enemyFleet: {
      side: 'defender',
      playerName: 'Gran Armada Ironclad',
      factionId: 'ironclad',
      blueprints: [
        makeBlueprint(
          'ac12-e-dr',
          'Sovereign Hammer',
          'ironclad',
          'dreadnaught',
          'rail_artillery',
          'reactive_armor',
        ),
        makeBlueprint(
          'ac12-e-bb',
          'Valkyrie Torpedo BB',
          'ironclad',
          'battleship',
          'heavy_torpedo',
          'point_defense',
        ),
        makeBlueprint(
          'ac12-e-art',
          'Longbow Siege',
          'ironclad',
          'artillery',
          'rail_artillery',
          'none',
        ),
        makeBlueprint(
          'ac12-e-gun',
          'Bulwark Flak',
          'ironclad',
          'gunship',
          'flak_battery',
          'reactive_armor',
        ),
      ],
      stacks: [
        { blueprintId: 'ac12-e-dr', count: 2 },
        { blueprintId: 'ac12-e-bb', count: 2 },
        { blueprintId: 'ac12-e-art', count: 3 },
        { blueprintId: 'ac12-e-gun', count: 6 },
      ],
    },
    starThresholds: {
      twoStarMinRemainingPct: 0.35,
      threeStarMinRemainingPct: 0.58,
    },
  },
];

/**
 * Evaluates 0..3 stars for an Academy challenge battle result.
 * - 0 if the player (attacker) did not win.
 * - 1 if won below twoStarMinRemainingPct.
 * - 2 or 3 based on (remainingBudget + survivingPlayerCost) / challenge.budget vs starThresholds.
 */
export function evaluateAcademyStars(
  challenge: AcademyChallenge,
  spentCredits: number,
  log: BattleLog,
): 0 | 1 | 2 | 3 {
  if (log.winner !== 'attacker') {
    return 0;
  }

  const remainingBudget = Math.max(0, challenge.budget - Math.max(0, spentCredits));
  const survivingPlayerCost = Math.max(0, log.summary.attacker.survivingCost);
  const efficiencyRatio =
    challenge.budget > 0
      ? (remainingBudget + survivingPlayerCost) / challenge.budget
      : 0;

  if (efficiencyRatio >= challenge.starThresholds.threeStarMinRemainingPct) {
    return 3;
  }
  if (efficiencyRatio >= challenge.starThresholds.twoStarMinRemainingPct) {
    return 2;
  }
  return 1;
}
