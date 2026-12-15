import React, { useMemo, useState } from 'react';
import {
  ArrowLeft,
  Film,
  Minus,
  Plus,
  RefreshCw,
  Settings,
  SlidersHorizontal,
  Swords,
  Wrench,
} from 'lucide-react';
import {
  FACTIONS,
  HULLS,
  SPECIALS,
  WEAPONS,
  createStarterBlueprints,
} from '../core/data/catalog';
import { SKIRMISH_PRESETS, type SkirmishPreset } from '../core/data/presets';
import type {
  BattleSetup,
  FactionId,
  FleetUnitStack,
  ShipBlueprint,
} from '../core/types';
import { soundEngine } from '../audio/SoundEngine';
import { ShipDesignerModal } from './ShipDesignerModal';

export interface SkirmishSandboxViewProps {
  onLaunchBattle: (setup: BattleSetup) => void;
  onBackToMenu: () => void;
  onOpenSettings: () => void;
}

const FACTION_IDS: FactionId[] = ['vaelori', 'ironclad', 'klyx'];

interface SideDraft {
  playerName: string;
  factionId: FactionId;
  blueprints: ShipBlueprint[];
  counts: Record<string, number>;
}

function draftFromPresetSide(side: BattleSetup['attacker']): SideDraft {
  const counts: Record<string, number> = {};
  for (const s of side.stacks) {
    counts[s.blueprintId] = s.count;
  }
  return {
    playerName: side.playerName,
    factionId: side.factionId,
    blueprints: side.blueprints.map((b) => ({ ...b })),
    counts,
  };
}

function estimateTotalEntities(side: SideDraft): { ships: number; drones: number; value: number } {
  let ships = 0;
  let drones = 0;
  let value = 0;
  const faction = FACTIONS[side.factionId];
  for (const bp of side.blueprints) {
    const n = side.counts[bp.id] ?? 0;
    if (n <= 0) continue;
    ships += n;
    value += n * bp.totalCost;
    const cap = HULLS[bp.hullId].droneCapacity;
    if (cap > 0) {
      drones += Math.round(n * cap * faction.droneSwarmMultiplier);
    }
  }
  return { ships, drones, value };
}

export const SkirmishSandboxView: React.FC<SkirmishSandboxViewProps> = ({
  onLaunchBattle,
  onBackToMenu,
  onOpenSettings,
}) => {
  const initialPreset = SKIRMISH_PRESETS[0];
  const [activePresetId, setActivePresetId] = useState<string | null>(initialPreset.id);
  const [planetName, setPlanetName] = useState<string>(initialPreset.setup.planetName);
  const [planetColor, setPlanetColor] = useState<string>(initialPreset.setup.planetColor);
  const [seed, setSeed] = useState<number>(initialPreset.setup.seed);

  const [attacker, setAttacker] = useState<SideDraft>(() =>
    draftFromPresetSide(initialPreset.setup.attacker),
  );
  const [defender, setDefender] = useState<SideDraft>(() =>
    draftFromPresetSide(initialPreset.setup.defender),
  );

  const [designerSide, setDesignerSide] = useState<'attacker' | 'defender' | null>(null);

  const attackerStats = useMemo(() => estimateTotalEntities(attacker), [attacker]);
  const defenderStats = useMemo(() => estimateTotalEntities(defender), [defender]);

  const click = () => {
    soundEngine.unlock();
    soundEngine.playUiClick();
  };

  const loadPreset = (preset: SkirmishPreset, launchImmediately = false) => {
    soundEngine.unlock();
    if (launchImmediately) {
      soundEngine.playTurnSubmit();
      onLaunchBattle(preset.setup);
      return;
    }
    soundEngine.playUiClick();
    setActivePresetId(preset.id);
    setPlanetName(preset.setup.planetName);
    setPlanetColor(preset.setup.planetColor);
    setSeed(preset.setup.seed);
    setAttacker(draftFromPresetSide(preset.setup.attacker));
    setDefender(draftFromPresetSide(preset.setup.defender));
  };

  const changeFaction = (side: 'attacker' | 'defender', factionId: FactionId) => {
    click();
    setActivePresetId(null);
    const starters = createStarterBlueprints(factionId);
    const defaultCounts: Record<string, number> = {};
    if (starters[0]) defaultCounts[starters[0].id] = 10;
    if (starters[1]) defaultCounts[starters[1].id] = 4;
    if (starters[2]) defaultCounts[starters[2].id] = 2;

    const nextDraft: SideDraft = {
      playerName: `${FACTIONS[factionId].shortName} ${side === 'attacker' ? 'Alpha' : 'Omega'}`,
      factionId,
      blueprints: starters,
      counts: defaultCounts,
    };
    if (side === 'attacker') setAttacker(nextDraft);
    else setDefender(nextDraft);
  };

  const setShipCount = (side: 'attacker' | 'defender', bpId: string, val: number) => {
    setActivePresetId(null);
    const clamped = Math.max(0, Math.min(120, Math.floor(val)));
    const updater = (prev: SideDraft): SideDraft => ({
      ...prev,
      counts: { ...prev.counts, [bpId]: clamped },
    });
    if (side === 'attacker') setAttacker(updater);
    else setDefender(updater);
  };

  const handleLaunch = () => {
    if (attackerStats.ships <= 0 || defenderStats.ships <= 0) return;
    soundEngine.unlock();
    soundEngine.playTurnSubmit();

    const toStacks = (draft: SideDraft): FleetUnitStack[] =>
      draft.blueprints
        .filter((b) => (draft.counts[b.id] ?? 0) > 0)
        .map((b) => ({ blueprintId: b.id, count: draft.counts[b.id] }));

    const setup: BattleSetup = {
      id: `sandbox-${Date.now().toString(36)}`,
      seed,
      planetName: planetName.trim() || 'Sector Sandbox',
      planetColor,
      nebulaSeed: (seed * 31) % 9973,
      attacker: {
        side: 'attacker',
        playerName: attacker.playerName.trim() || 'Atacante',
        factionId: attacker.factionId,
        blueprints: attacker.blueprints,
        stacks: toStacks(attacker),
      },
      defender: {
        side: 'defender',
        playerName: defender.playerName.trim() || 'Defensor',
        factionId: defender.factionId,
        blueprints: defender.blueprints,
        stacks: toStacks(defender),
      },
    };
    onLaunchBattle(setup);
  };

  const renderSidePanel = (
    sideKey: 'attacker' | 'defender',
    draft: SideDraft,
    stats: { ships: number; drones: number; value: number },
    accentColor: string,
    title: string,
  ) => (
    <div className="panel">
      <div className="panel-header">
        <div className="cic-row">
          <h2 className="panel-title" style={{ color: accentColor }}>
            {title}
          </h2>
          <span className="badge mono">{stats.ships} naves</span>
          {stats.drones > 0 && <span className="badge badge-emerald mono">+{stats.drones} drones</span>}
          <span className="badge badge-amber mono">{stats.value} cr</span>
        </div>
        <button
          type="button"
          className="btn btn-sm btn-cyan"
          onClick={() => {
            click();
            setDesignerSide(sideKey);
          }}
        >
          <Wrench size={13} />
          Añadir Plano
        </button>
      </div>

      <div className="panel-body cic-stack">
        <div className="cic-row" style={{ gap: 8 }}>
          <input
            className="cic-input"
            style={{ flex: 1 }}
            value={draft.playerName}
            onChange={(e) => {
              const val = e.target.value;
              if (sideKey === 'attacker') setAttacker((p) => ({ ...p, playerName: val }));
              else setDefender((p) => ({ ...p, playerName: val }));
            }}
            placeholder="Nombre de la flota"
          />
          <div className="segmented">
            {FACTION_IDS.map((fid) => (
              <button
                key={fid}
                type="button"
                className={draft.factionId === fid ? 'active' : ''}
                onClick={() => changeFaction(sideKey, fid)}
              >
                {FACTIONS[fid].shortName}
              </button>
            ))}
          </div>
        </div>

        <div className="cic-stack" style={{ gap: 8 }}>
          {draft.blueprints.map((bp) => {
            const count = draft.counts[bp.id] ?? 0;
            const hull = HULLS[bp.hullId];
            const maxSlider = hull.hullClass === 'light' ? 120 : hull.hullClass === 'capital' || hull.hullClass === 'carrier' ? 12 : 40;
            return (
              <div key={bp.id} className="build-row">
                <div>
                  <div className="cic-row" style={{ gap: 6 }}>
                    <strong style={{ fontSize: 13 }}>{bp.name}</strong>
                    <span className="badge mono">{bp.totalCost} cr</span>
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                    {hull.name} · {WEAPONS[bp.weaponId].name}
                    {bp.specialId !== 'none' ? ` · ${SPECIALS[bp.specialId].name}` : ''}
                  </div>
                </div>

                <input
                  className="cic-range"
                  type="range"
                  min={0}
                  max={maxSlider}
                  value={Math.min(maxSlider, count)}
                  onChange={(e) => setShipCount(sideKey, bp.id, Number(e.target.value))}
                />

                <div className="cic-row" style={{ gap: 6 }}>
                  <button
                    type="button"
                    className="btn btn-sm btn-icon"
                    disabled={count <= 0}
                    onClick={() => {
                      click();
                      setShipCount(sideKey, bp.id, count - 1);
                    }}
                  >
                    <Minus size={13} />
                  </button>
                  <span className="mono" style={{ minWidth: 34, textAlign: 'center', fontWeight: 700 }}>
                    {count}
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm btn-icon"
                    onClick={() => {
                      click();
                      setShipCount(sideKey, bp.id, count + 1);
                    }}
                  >
                    <Plus size={13} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );

  const designerDraft = designerSide === 'attacker' ? attacker : defender;

  return (
    <div className="cic-screen">
      <header className="cic-topbar">
        <div className="cic-row" style={{ gap: 12 }}>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              click();
              onBackToMenu();
            }}
          >
            <ArrowLeft size={14} />
            Menú
          </button>
          <div className="cic-brand">
            <div className="cic-brand-mark">
              <SlidersHorizontal size={16} />
            </div>
            <div>
              <div className="cic-brand-title">Simulador de Combate (Sandbox)</div>
              <div className="cic-brand-sub">Laboratorio 3D · Presets Masivos y Pruebas de Contramedidas</div>
            </div>
          </div>
        </div>

        <div className="cic-row">
          <span className="badge badge-cyan mono">
            Total Escena: ~{attackerStats.ships + attackerStats.drones + defenderStats.ships + defenderStats.drones}{' '}
            unidades
          </span>
          <button
            type="button"
            className="btn btn-primary"
            disabled={attackerStats.ships <= 0 || defenderStats.ships <= 0}
            onClick={handleLaunch}
          >
            <Film size={15} />
            LANZAR BATALLA 3D
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={() => {
              click();
              onOpenSettings();
            }}
            aria-label="Configuración"
          >
            <Settings size={16} />
          </button>
        </div>
      </header>

      <main className="split-main">
        {/* 1-Click Presets */}
        <section className="cic-stack" style={{ gap: 10 }}>
          <div className="cic-row-between">
            <div className="panel-title">Escenarios Preconfigurados (Carga en 1 Clic)</div>
            <div className="cic-row" style={{ gap: 8 }}>
              <input
                className="cic-input"
                style={{ width: 170, height: 30 }}
                value={planetName}
                onChange={(e) => setPlanetName(e.target.value)}
                placeholder="Nombre del planeta"
              />
              <button
                type="button"
                className="btn btn-sm btn-ghost mono"
                onClick={() => {
                  click();
                  setSeed(Math.floor(100000 + Math.random() * 899999));
                }}
                title="Nueva semilla determinística"
              >
                <RefreshCw size={12} />
                Seed: {seed}
              </button>
            </div>
          </div>

          <div className="preset-strip">
            {SKIRMISH_PRESETS.map((preset) => (
              <div
                key={preset.id}
                className={`preset-card ${activePresetId === preset.id ? 'active' : ''}`}
              >
                <div className="cic-row-between">
                  <strong style={{ fontSize: 13.5 }}>{preset.name}</strong>
                  <Swords size={14} color="var(--amber)" />
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--cyan)' }}>{preset.subtitle}</div>
                <p style={{ margin: 0, fontSize: 12, color: 'var(--text-secondary)', flex: 1 }}>
                  {preset.description}
                </p>
                <div className="cic-row" style={{ marginTop: 6 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ flex: 1 }}
                    onClick={() => loadPreset(preset, false)}
                  >
                    Cargar y Editar
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => loadPreset(preset, true)}
                  >
                    <Film size={13} />
                    Ver Ya
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* Attacker vs Defender Fleet Editors */}
        <section className="sandbox-two-col">
          {renderSidePanel('attacker', attacker, attackerStats, 'var(--cyan)', 'Flota Atacante (Oeste)')}
          {renderSidePanel('defender', defender, defenderStats, 'var(--amber)', 'Flota Defensora (Este)')}
        </section>
      </main>

      {designerSide && (
        <ShipDesignerModal
          factionId={designerDraft.factionId}
          unlockedTechs={FACTIONS[designerDraft.factionId].availableTechs}
          existingBlueprints={designerDraft.blueprints}
          onCreateBlueprint={(bp) => {
            setActivePresetId(null);
            if (designerSide === 'attacker') {
              setAttacker((prev) => ({
                ...prev,
                blueprints: [...prev.blueprints, bp],
                counts: { ...prev.counts, [bp.id]: 1 },
              }));
            } else {
              setDefender((prev) => ({
                ...prev,
                blueprints: [...prev.blueprints, bp],
                counts: { ...prev.counts, [bp.id]: 1 },
              }));
            }
          }}
          onClose={() => setDesignerSide(null)}
        />
      )}
    </div>
  );
};
