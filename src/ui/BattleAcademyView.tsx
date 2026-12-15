import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Film,
  GraduationCap,
  HelpCircle,
  Minus,
  Plus,
  Settings,
  Sparkles,
  Star,
  Swords,
  Trash2,
  Wrench,
} from 'lucide-react';
import { ACADEMY_CHALLENGES } from '../core/data/academy';
import {
  FACTIONS,
  HULLS,
  SPECIALS,
  WEAPONS,
  createStarterBlueprints,
} from '../core/data/catalog';
import type {
  AcademyChallenge,
  BattleFleetSpec,
  FleetUnitStack,
  ShipBlueprint,
} from '../core/types';
import { soundEngine } from '../audio/SoundEngine';
import { ShipDesignerModal } from './ShipDesignerModal';

export interface BattleAcademyViewProps {
  starsByChallengeId: Record<string, number>;
  onLaunchChallenge: (
    challenge: AcademyChallenge,
    playerSpec: BattleFleetSpec,
    spentCredits: number,
  ) => void;
  onBackToMenu: () => void;
  onOpenSettings: () => void;
}

export const BattleAcademyView: React.FC<BattleAcademyViewProps> = ({
  starsByChallengeId,
  onLaunchChallenge,
  onBackToMenu,
  onOpenSettings,
}) => {
  const [selectedId, setSelectedId] = useState<string>(ACADEMY_CHALLENGES[0].id);
  const [showHint, setShowHint] = useState<boolean>(false);
  const [showDesigner, setShowDesigner] = useState<boolean>(false);

  const challenge = useMemo(
    () => ACADEMY_CHALLENGES.find((c) => c.id === selectedId) ?? ACADEMY_CHALLENGES[0],
    [selectedId],
  );

  const [blueprints, setBlueprints] = useState<ShipBlueprint[]>(() =>
    createStarterBlueprints(challenge.playerFactionId),
  );
  const [counts, setCounts] = useState<Record<string, number>>({});

  useEffect(() => {
    setBlueprints(createStarterBlueprints(challenge.playerFactionId));
    setCounts({});
    setShowHint(false);
  }, [challenge.id]);

  const totalStars = useMemo(
    () =>
      ACADEMY_CHALLENGES.reduce((acc, c) => acc + Math.min(3, starsByChallengeId[c.id] ?? 0), 0),
    [starsByChallengeId],
  );
  const maxStars = ACADEMY_CHALLENGES.length * 3;

  const spentCredits = useMemo(
    () => blueprints.reduce((acc, bp) => acc + (counts[bp.id] ?? 0) * bp.totalCost, 0),
    [blueprints, counts],
  );
  const remainingCredits = Math.max(0, challenge.budget - spentCredits);
  const totalShips = Object.values(counts).reduce((a, b) => a + b, 0);

  const playerFaction = FACTIONS[challenge.playerFactionId];
  const enemyFaction = FACTIONS[challenge.enemyFleet.factionId];

  const click = () => {
    soundEngine.unlock();
    soundEngine.playUiClick();
  };

  const setCount = (bpId: string, nextVal: number) => {
    const bp = blueprints.find((b) => b.id === bpId);
    if (!bp) return;
    const prev = counts[bpId] ?? 0;
    const maxAffordable = prev + Math.floor(remainingCredits / Math.max(1, bp.totalCost));
    const clamped = Math.max(0, Math.min(maxAffordable, Math.floor(nextVal)));
    setCounts((c) => ({ ...c, [bpId]: clamped }));
  };

  const handleQuickFill = () => {
    click();
    if (remainingCredits <= 0 || blueprints.length === 0) return;
    // Prefer custom blueprints first, then starter blueprints
    const customFirst = [...blueprints].reverse();
    const next = { ...counts };
    let rem = remainingCredits;
    for (const bp of customFirst) {
      const canBuy = Math.floor(rem / Math.max(1, bp.totalCost));
      if (canBuy > 0) {
        next[bp.id] = (next[bp.id] ?? 0) + canBuy;
        rem -= canBuy * bp.totalCost;
      }
    }
    setCounts(next);
  };

  const handleLaunch = () => {
    if (totalShips <= 0) return;
    soundEngine.unlock();
    soundEngine.playTurnSubmit();
    const stacks: FleetUnitStack[] = blueprints
      .filter((bp) => (counts[bp.id] ?? 0) > 0)
      .map((bp) => ({ blueprintId: bp.id, count: counts[bp.id] }));

    const playerSpec: BattleFleetSpec = {
      side: 'attacker',
      playerName: `Cadete (${playerFaction.shortName})`,
      factionId: challenge.playerFactionId,
      blueprints,
      stacks,
    };
    onLaunchChallenge(challenge, playerSpec, spentCredits);
  };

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
            <div className="cic-brand-mark" style={{ color: 'var(--emerald)', borderColor: 'var(--border-emerald)', background: 'var(--emerald-soft)' }}>
              <GraduationCap size={17} />
            </div>
            <div>
              <div className="cic-brand-title">Academia de Batalla</div>
              <div className="cic-brand-sub">12 Desafíos de Contramedidas Tácticas</div>
            </div>
          </div>
        </div>

        <div className="cic-row">
          <span className="badge badge-amber mono">
            <Star size={12} /> {totalStars} / {maxStars} Estrellas
          </span>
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

      <div className="split-workspace">
        {/* Sidebar: 12 Challenges */}
        <aside className="split-sidebar">
          <div className="panel-title" style={{ padding: '2px 4px 6px' }}>
            Currículo Táctico (12 Misiones)
          </div>
          {ACADEMY_CHALLENGES.map((c) => {
            const stars = Math.min(3, starsByChallengeId[c.id] ?? 0);
            const active = c.id === challenge.id;
            return (
              <button
                key={c.id}
                type="button"
                className={`challenge-item ${active ? 'active' : ''}`}
                onClick={() => {
                  click();
                  setSelectedId(c.id);
                }}
              >
                <div className="cic-row-between">
                  <strong style={{ fontSize: 13 }}>{c.title}</strong>
                  <span className="mono" style={{ fontSize: 12, color: 'var(--amber)' }}>
                    {'★'.repeat(stars)}
                    <span style={{ color: 'var(--text-muted)' }}>{'☆'.repeat(3 - stars)}</span>
                  </span>
                </div>
                <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{c.subtitle}</span>
                <div className="cic-row-between" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  <span>{FACTIONS[c.playerFactionId].shortName} vs {FACTIONS[c.enemyFleet.factionId].shortName}</span>
                  <span className="mono">{c.budget} cr</span>
                </div>
              </button>
            );
          })}
        </aside>

        {/* Main Workspace */}
        <main className="split-main">
          {/* Briefing & Enemy Intel */}
          <div className="sandbox-two-col">
            <div className="panel">
              <div className="panel-header">
                <h2 className="panel-title">Informe de Misión</h2>
                <span className="badge badge-cyan">{playerFaction.name}</span>
              </div>
              <div className="panel-body cic-stack">
                <div>
                  <h3 style={{ margin: '0 0 4px', fontSize: 18 }}>{challenge.title}</h3>
                  <div style={{ fontSize: 12.5, color: 'var(--amber)' }}>{challenge.subtitle}</div>
                </div>
                <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)' }}>
                  {challenge.briefing}
                </p>

                <div className="cic-row-between" style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 10 }}>
                  <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    2★ ≥ {Math.round(challenge.starThresholds.twoStarMinRemainingPct * 100)}% eficiencia · 3★ ≥{' '}
                    {Math.round(challenge.starThresholds.threeStarMinRemainingPct * 100)}%
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => {
                      click();
                      setShowHint((h) => !h);
                    }}
                  >
                    <HelpCircle size={13} />
                    {showHint ? 'Ocultar Pista' : 'Ver Pista Táctica'}
                  </button>
                </div>

                {showHint && (
                  <div
                    style={{
                      padding: '10px 12px',
                      background: 'var(--cyan-soft)',
                      border: '1px solid var(--border-cyan)',
                      borderRadius: 'var(--radius-sm)',
                      fontSize: 12.5,
                      color: 'var(--text-primary)',
                    }}
                  >
                    <strong style={{ color: 'var(--cyan)' }}>Pista Táctica:</strong> {challenge.tacticalHint}
                  </div>
                )}
              </div>
            </div>

            <div className="panel">
              <div className="panel-header">
                <h2 className="panel-title cic-row">
                  <Swords size={14} color="var(--crimson)" />
                  Flota Enemiga Detectada
                </h2>
                <span className="badge badge-crimson">{enemyFaction.name}</span>
              </div>
              <div className="panel-body cic-stack" style={{ gap: 8 }}>
                {challenge.enemyFleet.stacks.map((stack) => {
                  const bp = challenge.enemyFleet.blueprints.find((b) => b.id === stack.blueprintId);
                  if (!bp) return null;
                  return (
                    <div
                      key={stack.blueprintId}
                      style={{
                        padding: '9px 11px',
                        background: 'var(--bg-inset)',
                        border: '1px solid var(--border-subtle)',
                        borderRadius: 'var(--radius-sm)',
                      }}
                    >
                      <div className="cic-row-between">
                        <strong style={{ fontSize: 13 }}>{bp.name}</strong>
                        <span className="badge badge-crimson mono">×{stack.count}</span>
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 3 }}>
                        {HULLS[bp.hullId].name} · {WEAPONS[bp.weaponId].name}
                        {bp.specialId !== 'none' ? ` · ${SPECIALS[bp.specialId].name}` : ''}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Fleet Builder */}
          <div className="panel">
            <div className="panel-header">
              <div className="cic-row" style={{ gap: 12 }}>
                <h2 className="panel-title">Tu Flota de Contramedida</h2>
                <span className={`badge mono ${remainingCredits > 0 ? 'badge-amber' : 'badge-emerald'}`}>
                  Presupuesto: {spentCredits} / {challenge.budget} cr (Resta {remainingCredits})
                </span>
                <span className="badge badge-cyan mono">{totalShips} naves</span>
              </div>
              <div className="cic-row">
                <button
                  type="button"
                  className="btn btn-sm btn-cyan"
                  onClick={() => {
                    click();
                    setShowDesigner(true);
                  }}
                >
                  <Wrench size={13} />
                  Diseñar Nuevo Plano
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-emerald"
                  disabled={remainingCredits <= 0}
                  onClick={handleQuickFill}
                >
                  <Sparkles size={13} />
                  Auto-Completar
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  disabled={totalShips === 0}
                  onClick={() => {
                    click();
                    setCounts({});
                  }}
                >
                  <Trash2 size={13} />
                  Limpiar
                </button>
              </div>
            </div>

            <div className="panel-body cic-stack" style={{ gap: 8 }}>
              {blueprints.map((bp) => {
                const count = counts[bp.id] ?? 0;
                const maxSlider = count + Math.floor(remainingCredits / Math.max(1, bp.totalCost));
                return (
                  <div key={bp.id} className="build-row">
                    <div>
                      <div className="cic-row" style={{ gap: 8 }}>
                        <strong>{bp.name}</strong>
                        <span className="badge badge-amber mono">{bp.totalCost} cr</span>
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                        {HULLS[bp.hullId].name} · {WEAPONS[bp.weaponId].name}
                        {bp.specialId !== 'none' ? ` · ${SPECIALS[bp.specialId].name}` : ''}
                      </div>
                    </div>

                    <input
                      className="cic-range"
                      type="range"
                      min={0}
                      max={Math.max(count, maxSlider)}
                      value={count}
                      disabled={maxSlider === 0 && count === 0}
                      onChange={(e) => setCount(bp.id, Number(e.target.value))}
                    />

                    <div className="cic-row" style={{ gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-sm btn-icon"
                        disabled={count <= 0}
                        onClick={() => {
                          click();
                          setCount(bp.id, count - 1);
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
                        disabled={remainingCredits < bp.totalCost}
                        onClick={() => {
                          click();
                          setCount(bp.id, count + 1);
                        }}
                      >
                        <Plus size={13} />
                      </button>
                    </div>
                  </div>
                );
              })}

              <div className="cic-row-between" style={{ paddingTop: 10 }}>
                <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                  Usa <strong>Diseñar Nuevo Plano</strong> para aprovechar las tecnologías desbloqueadas de esta misión (
                  {challenge.unlockedTechs.length} techs).
                </span>
                <button
                  type="button"
                  className="btn btn-primary btn-lg"
                  disabled={totalShips <= 0}
                  onClick={handleLaunch}
                >
                  <Film size={16} />
                  LANZAR BATALLA 3D
                </button>
              </div>
            </div>
          </div>
        </main>
      </div>

      {showDesigner && (
        <ShipDesignerModal
          factionId={challenge.playerFactionId}
          unlockedTechs={challenge.unlockedTechs}
          existingBlueprints={blueprints}
          onCreateBlueprint={(bp) => setBlueprints((prev) => [...prev, bp])}
          onClose={() => setShowDesigner(false)}
        />
      )}
    </div>
  );
};
