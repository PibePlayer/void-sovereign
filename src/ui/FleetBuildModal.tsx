import React, { useMemo, useState } from 'react';
import { Hammer, Minus, Plus, Sparkles, Trash2, X } from 'lucide-react';
import { HULLS, SPECIALS, WEAPONS } from '../core/data/catalog';
import { computeFleetValue, countFleetShips } from '../core/strategy/gameEngine';
import type { Fleet, FleetUnitStack, ShipBlueprint } from '../core/types';
import { soundEngine } from '../audio/SoundEngine';

export interface FleetBuildModalProps {
  fleet: Fleet;
  blueprints: ShipBlueprint[];
  availableCredits: number;
  draftBuilds: FleetUnitStack[];
  onSaveBuilds: (builds: FleetUnitStack[]) => void;
  onClose: () => void;
}

export const FleetBuildModal: React.FC<FleetBuildModalProps> = ({
  fleet,
  blueprints,
  availableCredits,
  draftBuilds,
  onSaveBuilds,
  onClose,
}) => {
  const [counts, setCounts] = useState<Record<string, number>>(() => {
    const initial: Record<string, number> = {};
    for (const s of draftBuilds) {
      if (s.count > 0) initial[s.blueprintId] = s.count;
    }
    return initial;
  });

  const existingByBp = useMemo(() => {
    const m = new Map<string, number>();
    for (const s of fleet.units) {
      m.set(s.blueprintId, (m.get(s.blueprintId) ?? 0) + s.count);
    }
    return m;
  }, [fleet.units]);

  const initialDraftCost = useMemo(() => {
    const bpMap = new Map(blueprints.map((b) => [b.id, b]));
    return draftBuilds.reduce(
      (acc, s) => acc + (bpMap.get(s.blueprintId)?.totalCost ?? 0) * s.count,
      0,
    );
  }, [blueprints, draftBuilds]);

  // Budget available to spend in this modal = remaining global credits + whatever this fleet already reserved
  const modalBudget = availableCredits + initialDraftCost;

  const currentSpend = useMemo(() => {
    let sum = 0;
    for (const bp of blueprints) {
      sum += (counts[bp.id] ?? 0) * bp.totalCost;
    }
    return sum;
  }, [blueprints, counts]);

  const remaining = Math.max(0, modalBudget - currentSpend);
  const queuedShips = Object.values(counts).reduce((a, b) => a + b, 0);
  const currentShips = countFleetShips(fleet);
  const currentFleetValue = computeFleetValue(fleet.units, blueprints);

  const click = () => {
    soundEngine.unlock();
    soundEngine.playUiClick();
  };

  const setCount = (bpId: string, nextVal: number) => {
    const bp = blueprints.find((b) => b.id === bpId);
    if (!bp) return;
    const prev = counts[bpId] ?? 0;
    const maxAffordable = prev + Math.floor(remaining / Math.max(1, bp.totalCost));
    const clamped = Math.max(0, Math.min(maxAffordable, Math.floor(nextVal)));
    setCounts((c) => ({ ...c, [bpId]: clamped }));
  };

  const handleQuickSpend = () => {
    click();
    if (remaining <= 0 || blueprints.length === 0) return;
    // Prefer the most expensive affordable blueprint first, then fill with cheapest
    const sortedDesc = [...blueprints].sort((a, b) => b.totalCost - a.totalCost);
    const next = { ...counts };
    let rem = remaining;
    for (const bp of sortedDesc) {
      if (bp.totalCost <= 0) continue;
      const canBuy = Math.floor(rem / bp.totalCost);
      if (canBuy > 0) {
        next[bp.id] = (next[bp.id] ?? 0) + canBuy;
        rem -= canBuy * bp.totalCost;
      }
    }
    setCounts(next);
  };

  const handleClear = () => {
    click();
    setCounts({});
  };

  const handleSave = () => {
    soundEngine.unlock();
    soundEngine.playShipSelect();
    const builds: FleetUnitStack[] = [];
    for (const bp of blueprints) {
      const n = counts[bp.id] ?? 0;
      if (n > 0) {
        builds.push({ blueprintId: bp.id, count: n });
      }
    }
    onSaveBuilds(builds);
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
      <div className="modal-shell" role="dialog" aria-modal="true" aria-label={`Construir Naves para ${fleet.name}`}>
        <div className="modal-header">
          <div>
            <h2 className="modal-title cic-row">
              <Hammer size={16} color="var(--amber)" />
              Astilleros Orbitales — {fleet.name}
            </h2>
            <p className="modal-subtitle">
              Las naves se construyen y unen a esta flota antes de ejecutar su movimiento o combate este turno.
            </p>
          </div>
          <div className="cic-row">
            <span className={`badge mono ${remaining > 0 ? 'badge-amber' : 'badge-emerald'}`}>
              Restante: {remaining} cr
            </span>
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              onClick={() => {
                click();
                onClose();
              }}
              aria-label="Cerrar astilleros"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="modal-body cic-stack">
          <div className="cic-row-between" style={{ padding: '10px 14px', background: 'var(--bg-inset)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)' }}>
            <div className="cic-row" style={{ gap: 18 }}>
              <div>
                <div className="telemetry-label">Flota Actual</div>
                <div className="mono" style={{ fontWeight: 700 }}>
                  {currentShips} naves ({currentFleetValue} cr)
                </div>
              </div>
              <div>
                <div className="telemetry-label">En Cola</div>
                <div className="mono" style={{ fontWeight: 700, color: 'var(--amber)' }}>
                  +{queuedShips} naves ({currentSpend} cr)
                </div>
              </div>
              <div>
                <div className="telemetry-label">Total Tras Refuerzo</div>
                <div className="mono" style={{ fontWeight: 700, color: 'var(--cyan)' }}>
                  {currentShips + queuedShips} naves ({currentFleetValue + currentSpend} cr)
                </div>
              </div>
            </div>
            <div className="cic-row">
              <button
                type="button"
                className="btn btn-sm btn-emerald"
                disabled={remaining <= 0}
                onClick={handleQuickSpend}
              >
                <Sparkles size={13} />
                Invertir Restante
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={queuedShips === 0}
                onClick={handleClear}
              >
                <Trash2 size={13} />
                Limpiar
              </button>
            </div>
          </div>

          <div className="cic-stack" style={{ gap: 8 }}>
            {blueprints.map((bp) => {
              const queued = counts[bp.id] ?? 0;
              const existing = existingByBp.get(bp.id) ?? 0;
              const maxSlider = queued + Math.floor(remaining / Math.max(1, bp.totalCost));
              return (
                <div key={bp.id} className="build-row">
                  <div>
                    <div className="cic-row" style={{ gap: 8 }}>
                      <strong style={{ fontSize: 13.5 }}>{bp.name}</strong>
                      <span className="badge badge-amber mono">{bp.totalCost} cr</span>
                      {existing > 0 && (
                        <span className="badge badge-cyan mono">Actual: {existing}</span>
                      )}
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 3 }}>
                      {HULLS[bp.hullId].name} · {WEAPONS[bp.weaponId].name}
                      {bp.specialId !== 'none' ? ` · ${SPECIALS[bp.specialId].name}` : ''}
                    </div>
                  </div>

                  <div className="cic-row" style={{ gap: 10 }}>
                    <input
                      className="cic-range"
                      type="range"
                      min={0}
                      max={Math.max(queued, maxSlider)}
                      value={queued}
                      disabled={maxSlider === 0 && queued === 0}
                      onChange={(e) => setCount(bp.id, Number(e.target.value))}
                    />
                  </div>

                  <div className="cic-row" style={{ gap: 6 }}>
                    <button
                      type="button"
                      className="btn btn-sm btn-icon"
                      disabled={queued <= 0}
                      onClick={() => {
                        click();
                        setCount(bp.id, queued - 1);
                      }}
                      aria-label={`Restar ${bp.name}`}
                    >
                      <Minus size={13} />
                    </button>
                    <span
                      className="mono"
                      style={{
                        minWidth: 36,
                        textAlign: 'center',
                        fontWeight: 700,
                        color: queued > 0 ? 'var(--amber)' : 'var(--text-muted)',
                      }}
                    >
                      +{queued}
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm btn-icon"
                      disabled={remaining < bp.totalCost}
                      onClick={() => {
                        click();
                        setCount(bp.id, queued + 1);
                      }}
                      aria-label={`Sumar ${bp.name}`}
                    >
                      <Plus size={13} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="modal-footer">
          <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            Los créditos no gastados se pierden al finalizar el turno.
          </span>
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
            <button type="button" className="btn btn-primary" onClick={handleSave}>
              Confirmar Cola ({currentSpend} cr)
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
