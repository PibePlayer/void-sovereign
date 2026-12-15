import React, { useEffect, useMemo, useState } from 'react';
import { Cpu, Lock, Plus, Shield, Sparkles, Wrench, X } from 'lucide-react';
import {
  FACTIONS,
  HULLS,
  SPECIALS,
  WEAPONS,
  computeBlueprintCost,
} from '../core/data/catalog';
import type {
  FactionId,
  HullId,
  ShipBlueprint,
  SpecialId,
  TechId,
  WeaponId,
} from '../core/types';
import { soundEngine } from '../audio/SoundEngine';

export interface ShipDesignerModalProps {
  factionId: FactionId;
  unlockedTechs: TechId[];
  existingBlueprints: ShipBlueprint[];
  onCreateBlueprint: (bp: ShipBlueprint) => void;
  onClose: () => void;
}

const HULL_ORDER: HullId[] = [
  'striker',
  'gunship',
  'cruiser',
  'artillery',
  'battleship',
  'dreadnaught',
  'factory',
];

export const ShipDesignerModal: React.FC<ShipDesignerModalProps> = ({
  factionId,
  unlockedTechs,
  existingBlueprints,
  onCreateBlueprint,
  onClose,
}) => {
  const faction = FACTIONS[factionId];
  const unlockedSet = useMemo(() => new Set<TechId>(unlockedTechs), [unlockedTechs]);
  const availableTechSet = useMemo(
    () => new Set<TechId>(faction.availableTechs),
    [faction.availableTechs],
  );

  const isTechAllowedAndUnlocked = (req: TechId | null): boolean => {
    if (!req) return true;
    return availableTechSet.has(req) && unlockedSet.has(req);
  };

  const isTechInFaction = (req: TechId | null): boolean => {
    if (!req) return true;
    return availableTechSet.has(req);
  };

  const [hullId, setHullId] = useState<HullId>('striker');
  const [weaponId, setWeaponId] = useState<WeaponId>('pulse_laser');
  const [specialId, setSpecialId] = useState<SpecialId>('none');
  const [customName, setCustomName] = useState<string>('');
  const [nameTouched, setNameTouched] = useState<boolean>(false);

  const hull = HULLS[hullId];
  const weapon = WEAPONS[weaponId];
  const special = SPECIALS[specialId];

  // Ensure valid weapon and special whenever hull changes
  useEffect(() => {
    const allowedWeapons = hull.allowedWeapons.filter((wid) =>
      isTechAllowedAndUnlocked(WEAPONS[wid].requiredTech),
    );
    if (!allowedWeapons.includes(weaponId)) {
      setWeaponId(allowedWeapons[0] ?? hull.allowedWeapons[0]);
    }
    const allowedSpecials = hull.allowedSpecials.filter((sid) =>
      isTechAllowedAndUnlocked(SPECIALS[sid].requiredTech),
    );
    if (!allowedSpecials.includes(specialId)) {
      setSpecialId(allowedSpecials[0] ?? 'none');
    }
  }, [hullId]);

  const autoSuggestedName = useMemo(() => {
    const prefix =
      specialId !== 'none'
        ? SPECIALS[specialId].name.split(' ')[0]
        : WEAPONS[weaponId].name.split(' ')[0];
    return `${prefix} ${HULLS[hullId].name}`;
  }, [hullId, weaponId, specialId]);

  const effectiveName = nameTouched && customName.trim().length > 0 ? customName.trim() : autoSuggestedName;
  const totalCost = computeBlueprintCost(hullId, weaponId, specialId);

  const effectiveHp = Math.round(
    hull.baseHp * faction.hpMultiplier * (1 + special.hpBonusPct),
  );
  const effectiveShield = Math.round(
    hull.baseShield * faction.shieldMultiplier * (1 + special.shieldBonusPct),
  );
  const effectiveSpeed = Math.round(
    hull.speed * faction.speedMultiplier * (1 + special.speedBonusPct),
  );
  const effectiveEvasionPct = Math.min(
    85,
    Math.round((hull.evasion + special.evasionBonus) * 100),
  );
  const effectiveDps = Math.round(
    (weapon.damage * hull.weaponMultiplier) / Math.max(0.2, weapon.cooldown),
  );

  const isDuplicateCombo = existingBlueprints.some(
    (b) => b.hullId === hullId && b.weaponId === weaponId && b.specialId === specialId,
  );

  const click = () => {
    soundEngine.unlock();
    soundEngine.playUiClick();
  };

  const handleCreate = () => {
    soundEngine.unlock();
    soundEngine.playShipSelect();
    const bp: ShipBlueprint = {
      id: `bp-${factionId}-${hullId}-${weaponId}-${specialId}-${Date.now().toString(36)}`,
      name: effectiveName,
      factionId,
      hullId,
      weaponId,
      specialId,
      totalCost,
    };
    onCreateBlueprint(bp);
    onClose();
  };

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          click();
          onClose();
        }
      }}
    >
      <div className="modal-shell modal-shell-lg" role="dialog" aria-modal="true" aria-label="Diseñador de Naves">
        <div className="modal-header">
          <div>
            <h2 className="modal-title cic-row">
              <Wrench size={16} color="var(--amber)" />
              Diseñador de Naves — {faction.name}
            </h2>
            <p className="modal-subtitle">
              ¿Cuál es el rol de esta nave? Selecciona Casco → Arma → Módulo Especial para contrarrestar la flota rival.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={() => {
              click();
              onClose();
            }}
            aria-label="Cerrar diseñador"
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body designer-grid">
          <div className="cic-stack">
            {/* Step 1: Hull */}
            <div className="panel">
              <div className="panel-header">
                <h3 className="panel-title">1. Selecciona el Casco y Rol Táctico</h3>
                <span className="badge badge-cyan">{hull.roleTitle}</span>
              </div>
              <div className="panel-body">
                <div className="option-grid">
                  {HULL_ORDER.filter((hid) => isTechInFaction(HULLS[hid].requiredTech)).map((hid) => {
                    const h = HULLS[hid];
                    const unlocked = isTechAllowedAndUnlocked(h.requiredTech);
                    const active = hullId === hid;
                    return (
                      <button
                        key={hid}
                        type="button"
                        disabled={!unlocked}
                        className={`option-card ${active ? 'active' : ''} ${!unlocked ? 'locked' : ''}`}
                        onClick={() => {
                          click();
                          setHullId(hid);
                        }}
                      >
                        <div className="cic-row-between">
                          <strong style={{ fontSize: 13 }}>{h.name}</strong>
                          <span className="mono" style={{ fontSize: 12, color: 'var(--amber)' }}>
                            {unlocked ? `${h.cost} cr` : <Lock size={12} />}
                          </span>
                        </div>
                        <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{h.roleTitle}</span>
                      </button>
                    );
                  })}
                </div>
                <p style={{ margin: '10px 0 0', fontSize: 12.5, color: 'var(--text-secondary)' }}>
                  {hull.guidance}
                </p>
              </div>
            </div>

            {/* Step 2: Weapon */}
            <div className="panel">
              <div className="panel-header">
                <h3 className="panel-title">2. Armamento Principal Permitido</h3>
                <span className="mono" style={{ fontSize: 12, color: 'var(--cyan)' }}>
                  Rango {weapon.range} · DPS ~{effectiveDps}
                </span>
              </div>
              <div className="panel-body">
                <div className="option-grid">
                  {hull.allowedWeapons
                    .filter((wid) => isTechInFaction(WEAPONS[wid].requiredTech))
                    .map((wid) => {
                      const w = WEAPONS[wid];
                      const unlocked = isTechAllowedAndUnlocked(w.requiredTech);
                      const active = weaponId === wid;
                      return (
                        <button
                          key={wid}
                          type="button"
                          disabled={!unlocked}
                          className={`option-card ${active ? 'active' : ''} ${!unlocked ? 'locked' : ''}`}
                          onClick={() => {
                            click();
                            setWeaponId(wid);
                          }}
                        >
                          <div className="cic-row-between">
                            <strong style={{ fontSize: 13 }}>{w.name}</strong>
                            <span className="mono" style={{ fontSize: 12, color: 'var(--amber)' }}>
                              {unlocked ? `+${w.cost}` : <Lock size={12} />}
                            </span>
                          </div>
                          <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                            Daño {w.damage} · CD {w.cooldown}s{w.aoeRadius > 0 ? ' · ÁREA' : ''}
                          </span>
                        </button>
                      );
                    })}
                </div>
                <p style={{ margin: '10px 0 0', fontSize: 12.5, color: 'var(--text-secondary)' }}>
                  {weapon.guidance}
                </p>
              </div>
            </div>

            {/* Step 3: Special */}
            <div className="panel">
              <div className="panel-header">
                <h3 className="panel-title">3. Módulo Especial Táctico</h3>
                <span className="badge">{special.name}</span>
              </div>
              <div className="panel-body">
                <div className="option-grid">
                  {hull.allowedSpecials
                    .filter((sid) => isTechInFaction(SPECIALS[sid].requiredTech))
                    .map((sid) => {
                      const s = SPECIALS[sid];
                      const unlocked = isTechAllowedAndUnlocked(s.requiredTech);
                      const active = specialId === sid;
                      return (
                        <button
                          key={sid}
                          type="button"
                          disabled={!unlocked}
                          className={`option-card ${active ? 'active' : ''} ${!unlocked ? 'locked' : ''}`}
                          onClick={() => {
                            click();
                            setSpecialId(sid);
                          }}
                        >
                          <div className="cic-row-between">
                            <strong style={{ fontSize: 13 }}>{s.name}</strong>
                            <span className="mono" style={{ fontSize: 12, color: 'var(--amber)' }}>
                              {unlocked ? (s.cost === 0 ? '0' : `+${s.cost}`) : <Lock size={12} />}
                            </span>
                          </div>
                          <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                            {s.strongAgainst[0]}
                          </span>
                        </button>
                      );
                    })}
                </div>
                <p style={{ margin: '10px 0 0', fontSize: 12.5, color: 'var(--text-secondary)' }}>
                  {special.guidance}
                </p>
              </div>
            </div>
          </div>

          {/* Right Column: Live Telemetry & Naming */}
          <div className="cic-stack">
            <div className="panel">
              <div className="panel-header">
                <h3 className="panel-title cic-row">
                  <Cpu size={14} color="var(--cyan)" />
                  Especificación del Plano
                </h3>
                <span className="badge badge-amber mono">{totalCost} cr / nave</span>
              </div>
              <div className="panel-body cic-stack">
                <div>
                  <label
                    htmlFor="bp-name-input"
                    style={{ display: 'block', fontSize: 11, color: 'var(--text-secondary)', marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.08em' }}
                  >
                    Nombre del Diseño
                  </label>
                  <input
                    id="bp-name-input"
                    className="cic-input"
                    style={{ width: '100%' }}
                    type="text"
                    value={nameTouched ? customName : autoSuggestedName}
                    onChange={(e) => {
                      setNameTouched(true);
                      setCustomName(e.target.value);
                    }}
                    placeholder={autoSuggestedName}
                  />
                </div>

                <div className="cic-stack" style={{ gap: 8 }}>
                  <div className="stat-bar-row">
                    <span>Casco (HP)</span>
                    <div className="stat-bar-track">
                      <div
                        className="stat-bar-fill emerald"
                        style={{ width: `${Math.min(100, (effectiveHp / 2200) * 100)}%` }}
                      />
                    </div>
                    <span className="mono" style={{ textAlign: 'right' }}>{effectiveHp}</span>
                  </div>

                  <div className="stat-bar-row">
                    <span>Escudos</span>
                    <div className="stat-bar-track">
                      <div
                        className="stat-bar-fill"
                        style={{ width: `${Math.min(100, (effectiveShield / 1200) * 100)}%` }}
                      />
                    </div>
                    <span className="mono" style={{ textAlign: 'right' }}>{effectiveShield}</span>
                  </div>

                  <div className="stat-bar-row">
                    <span>Velocidad</span>
                    <div className="stat-bar-track">
                      <div
                        className="stat-bar-fill amber"
                        style={{ width: `${Math.min(100, (effectiveSpeed / 65) * 100)}%` }}
                      />
                    </div>
                    <span className="mono" style={{ textAlign: 'right' }}>{effectiveSpeed}</span>
                  </div>

                  <div className="stat-bar-row">
                    <span>Evasión</span>
                    <div className="stat-bar-track">
                      <div
                        className="stat-bar-fill"
                        style={{ width: `${Math.min(100, effectiveEvasionPct)}%` }}
                      />
                    </div>
                    <span className="mono" style={{ textAlign: 'right' }}>{effectiveEvasionPct}%</span>
                  </div>

                  <div className="stat-bar-row">
                    <span>Alcance</span>
                    <div className="stat-bar-track">
                      <div
                        className="stat-bar-fill amber"
                        style={{ width: `${Math.min(100, (weapon.range / 200) * 100)}%` }}
                      />
                    </div>
                    <span className="mono" style={{ textAlign: 'right' }}>{weapon.range}u</span>
                  </div>
                </div>

                {hull.droneCapacity > 0 && (
                  <div className="badge badge-emerald" style={{ alignSelf: 'flex-start' }}>
                    <Sparkles size={12} />
                    Despliega ~{Math.round(hull.droneCapacity * faction.droneSwarmMultiplier)} drones al inicio
                  </div>
                )}

                <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 10 }}>
                  <div style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.08em', color: 'var(--emerald)', marginBottom: 6 }}>
                    Fuerte Contra
                  </div>
                  <div className="cic-row" style={{ flexWrap: 'wrap' }}>
                    {[...hull.strongAgainst, ...weapon.strongAgainst].slice(0, 5).map((tag) => (
                      <span key={tag} className="badge badge-emerald">
                        {tag}
                      </span>
                    ))}
                  </div>
                </div>

                <div>
                  <div style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.08em', color: 'var(--crimson)', marginBottom: 6 }}>
                    Vulnerable Ante
                  </div>
                  <div className="cic-row" style={{ flexWrap: 'wrap' }}>
                    {[...hull.weakAgainst, ...weapon.weakAgainst].slice(0, 5).map((tag) => (
                      <span key={tag} className="badge badge-crimson">
                        {tag}
                      </span>
                    ))}
                  </div>
                </div>

                {isDuplicateCombo && (
                  <div className="badge badge-amber" style={{ whiteSpace: 'normal', lineHeight: 1.35 }}>
                    <Shield size={12} />
                    Ya tienes un plano con esta misma combinación de casco, arma y módulo.
                  </div>
                )}
              </div>
            </div>

            <div className="panel">
              <div className="panel-header">
                <h3 className="panel-title">Planos Registrados ({existingBlueprints.length})</h3>
              </div>
              <div className="panel-body" style={{ maxHeight: 170, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
                {existingBlueprints.map((bp) => (
                  <div key={bp.id} className="cic-row-between" style={{ fontSize: 12, padding: '4px 0', borderBottom: '1px solid var(--border-subtle)' }}>
                    <span>
                      <strong>{bp.name}</strong>{' '}
                      <span style={{ color: 'var(--text-muted)' }}>
                        ({HULLS[bp.hullId].name} · {WEAPONS[bp.weaponId].name})
                      </span>
                    </span>
                    <span className="mono" style={{ color: 'var(--amber)' }}>{bp.totalCost} cr</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>

        <div className="modal-footer">
          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            Crear planos es gratis. Los créditos se gastan al construir naves en una flota.
          </div>
          <div className="cic-row">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                click();
                onClose();
              }}
            >
              Cancelar
            </button>
            <button type="button" className="btn btn-primary" onClick={handleCreate}>
              <Plus size={15} />
              Registrar Plano ({totalCost} cr/u)
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
