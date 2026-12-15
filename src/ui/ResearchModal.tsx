import React, { useMemo } from 'react';
import { Check, FlaskConical, Lock, X } from 'lucide-react';
import { FACTIONS, TECH_TREE } from '../core/data/catalog';
import type { FactionId, TechDef, TechId } from '../core/types';
import { soundEngine } from '../audio/SoundEngine';

export interface ResearchModalProps {
  factionId: FactionId;
  unlockedTechs: TechId[];
  selectedTechId: TechId | null;
  availableCredits: number;
  onSelectTech: (techId: TechId | null) => void;
  onClose: () => void;
}

const CATEGORY_META: { key: TechDef['category']; title: string; subtitle: string }[] = [
  { key: 'hull', title: 'Cascos de Combate', subtitle: 'Nuevas plataformas y tonelaje' },
  { key: 'weapon', title: 'Sistemas de Armamento', subtitle: 'Contramedidas ofensivas' },
  { key: 'special', title: 'Módulos Especiales', subtitle: 'Guerra electrónica y defensa' },
];

export const ResearchModal: React.FC<ResearchModalProps> = ({
  factionId,
  unlockedTechs,
  selectedTechId,
  availableCredits,
  onSelectTech,
  onClose,
}) => {
  const faction = FACTIONS[factionId];
  const unlockedSet = useMemo(() => new Set<TechId>(unlockedTechs), [unlockedTechs]);

  const factionTechs = useMemo(
    () => faction.availableTechs.map((id) => TECH_TREE[id]).filter(Boolean),
    [faction.availableTechs],
  );

  const selectedCost = selectedTechId ? TECH_TREE[selectedTechId]?.cost ?? 0 : 0;
  // Effective budget if user switches selection from current selectedTechId
  const effectiveBudget = availableCredits + selectedCost;

  const click = () => {
    soundEngine.unlock();
    soundEngine.playUiClick();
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
      <div className="modal-shell modal-shell-lg" role="dialog" aria-modal="true" aria-label="Árbol de Investigación">
        <div className="modal-header">
          <div>
            <h2 className="modal-title cic-row">
              <FlaskConical size={16} color="var(--cyan)" />
              Investigación Tecnológica — {faction.name}
            </h2>
            <p className="modal-subtitle">
              Puedes investigar 1 tecnología por turno. Se desbloquea al inicio del turno siguiente.
            </p>
          </div>
          <div className="cic-row">
            <span className="badge badge-amber mono">
              Disponible: {availableCredits} cr
            </span>
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              onClick={() => {
                click();
                onClose();
              }}
              aria-label="Cerrar investigación"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="modal-body">
          <div className="tech-columns">
            {CATEGORY_META.map((cat) => {
              const items = factionTechs.filter((t) => t.category === cat.key);
              return (
                <div key={cat.key} className="tech-column">
                  <div style={{ paddingBottom: 6, borderBottom: '1px solid var(--border-subtle)' }}>
                    <div style={{ fontSize: 13, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em' }}>
                      {cat.title}
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{cat.subtitle}</div>
                  </div>

                  {items.map((tech) => {
                    const isUnlocked = unlockedSet.has(tech.id);
                    const isSelected = selectedTechId === tech.id;
                    const canAfford = tech.cost <= effectiveBudget;

                    return (
                      <button
                        key={tech.id}
                        type="button"
                        disabled={isUnlocked || (!isSelected && !canAfford)}
                        className={`tech-card ${isUnlocked ? 'unlocked' : ''} ${isSelected ? 'selected' : ''}`}
                        onClick={() => {
                          click();
                          onSelectTech(isSelected ? null : tech.id);
                        }}
                      >
                        <div className="cic-row-between">
                          <strong style={{ fontSize: 13 }}>{tech.name}</strong>
                          {isUnlocked ? (
                            <span className="badge badge-emerald">
                              <Check size={11} />
                              Activa
                            </span>
                          ) : isSelected ? (
                            <span className="badge badge-amber mono">En Cola · {tech.cost} cr</span>
                          ) : (
                            <span className={`badge mono ${canAfford ? '' : 'badge-crimson'}`}>
                              {!canAfford && <Lock size={10} />}
                              {tech.cost} cr
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{tech.description}</div>
                        <div style={{ fontSize: 11.5, color: 'var(--cyan)', marginTop: 2 }}>
                          Counter: {tech.countersHint}
                        </div>
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>

        <div className="modal-footer">
          <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
            {selectedTechId ? (
              <span>
                Investigación programada:{' '}
                <strong style={{ color: 'var(--amber)' }}>{TECH_TREE[selectedTechId].name}</strong>{' '}
                <span className="mono">({TECH_TREE[selectedTechId].cost} cr)</span>
              </span>
            ) : (
              <span>Ninguna tecnología en cola para este turno.</span>
            )}
          </div>
          <div className="cic-row">
            {selectedTechId && (
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  click();
                  onSelectTech(null);
                }}
              >
                Quitar Selección
              </button>
            )}
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                click();
                onClose();
              }}
            >
              Confirmar
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
