import React, { useState } from 'react';
import {
  Compass,
  Crosshair,
  Film,
  GraduationCap,
  Play,
  RotateCcw,
  Settings,
  Shield,
  SlidersHorizontal,
  Star,
  Swords,
  Users,
} from 'lucide-react';
import { FACTIONS } from '../core/data/catalog';
import { STAR_MAPS } from '../core/data/maps';
import type { FactionId } from '../core/types';
import { soundEngine } from '../audio/SoundEngine';

export interface MainMenuProps {
  onStartInstantDemo: () => void;
  onStartConquest: (opts: {
    mapId: string;
    mode: 'ai' | 'hotseat';
    p1Faction: FactionId;
    p2Faction: FactionId;
    p1Name: string;
    p2Name: string;
  }) => void;
  onOpenAcademy: () => void;
  onOpenSandbox: () => void;
  onOpenSettings: () => void;
  hasSavedMatch: boolean;
  onResumeSavedMatch: () => void;
  academyStarsTotal: number;
  academyStarsMax: number;
}

const FACTION_IDS: FactionId[] = ['vaelori', 'ironclad', 'klyx'];

export const MainMenu: React.FC<MainMenuProps> = ({
  onStartInstantDemo,
  onStartConquest,
  onOpenAcademy,
  onOpenSandbox,
  onOpenSettings,
  hasSavedMatch,
  onResumeSavedMatch,
  academyStarsTotal,
  academyStarsMax,
}) => {
  const [showConquestSetup, setShowConquestSetup] = useState(false);
  const [mapId, setMapId] = useState<string>(STAR_MAPS[0].id);
  const [mode, setMode] = useState<'ai' | 'hotseat'>('ai');
  const [p1Faction, setP1Faction] = useState<FactionId>('vaelori');
  const [p2Faction, setP2Faction] = useState<FactionId>('klyx');
  const [p1Name, setP1Name] = useState<string>('Almirante P1');
  const [p2Name, setP2Name] = useState<string>('IA Comandante');

  const click = () => {
    soundEngine.unlock();
    soundEngine.playUiClick();
  };

  const handleModeChange = (nextMode: 'ai' | 'hotseat') => {
    click();
    setMode(nextMode);
    if (nextMode === 'ai' && p2Name === 'Almirante P2') {
      setP2Name('IA Comandante');
    } else if (nextMode === 'hotseat' && p2Name === 'IA Comandante') {
      setP2Name('Almirante P2');
    }
  };

  const handleLaunchConquest = () => {
    soundEngine.unlock();
    soundEngine.playTurnSubmit();
    onStartConquest({
      mapId,
      mode,
      p1Faction,
      p2Faction,
      p1Name: p1Name.trim() || 'Almirante P1',
      p2Name: p2Name.trim() || (mode === 'ai' ? 'IA Comandante' : 'Almirante P2'),
    });
  };

  return (
    <div className="cic-screen">
      <header className="cic-topbar">
        <div className="cic-brand">
          <div className="cic-brand-mark">
            <Compass size={17} />
          </div>
          <div>
            <div className="cic-brand-title">Void Sovereign</div>
            <div className="cic-brand-sub">Aerospace Tactical Command · WEGO 4X &amp; 3D Battle Cinema</div>
          </div>
        </div>
        <div className="cic-row">
          {hasSavedMatch && (
            <button
              type="button"
              className="btn btn-cyan"
              onClick={() => {
                click();
                onResumeSavedMatch();
              }}
            >
              <RotateCcw size={14} />
              Reanudar Partida Guardada
            </button>
          )}
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              click();
              onOpenSettings();
            }}
          >
            <Settings size={15} />
            Configuración
          </button>
        </div>
      </header>

      <main className="menu-layout">
        <div className="menu-container">
          {/* Hero Section */}
          <section className="menu-hero">
            <div>
              <div className="menu-eyebrow">Sucesor Espiritual de Galactic Reign · Motor 3D Local</div>
              <h1 className="menu-title">Mando Simultáneo. Cine Espacial 3D.</h1>
              <p className="menu-lead">
                Planifica turnos WEGO sobre sectores estelares, diseña contramedidas exactas contra la flota enemiga y
                observa batallas determinísticas en 3D con cámara cinematográfica y Battle Scan táctico.
              </p>
              <div className="menu-hero-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-lg"
                  onClick={() => {
                    soundEngine.unlock();
                    soundEngine.playTurnSubmit();
                    onStartInstantDemo();
                  }}
                >
                  <Film size={17} />
                  Batalla Demo Instantánea (90s 3D)
                </button>
                <button
                  type="button"
                  className="btn btn-cyan btn-lg"
                  onClick={() => {
                    click();
                    setShowConquestSetup((v) => !v);
                  }}
                >
                  <Swords size={17} />
                  {showConquestSetup ? 'Ocultar Configuración 1v1' : 'Nueva Conquista Galáctica'}
                </button>
              </div>
            </div>

            <div className="menu-hero-telemetry">
              <div className="cic-row-between">
                <span className="panel-title">Telemetría del Comando</span>
                <span className="badge badge-emerald">Offline-Ready · 60 FPS</span>
              </div>
              <div className="telemetry-grid">
                <div className="telemetry-cell">
                  <div className="telemetry-label">Facciones Jugables</div>
                  <div className="telemetry-value mono">3 Asimétricas</div>
                </div>
                <div className="telemetry-cell">
                  <div className="telemetry-label">Academia de Batalla</div>
                  <div className="telemetry-value mono" style={{ color: 'var(--amber)' }}>
                    {academyStarsTotal} / {academyStarsMax} ★
                  </div>
                </div>
                <div className="telemetry-cell">
                  <div className="telemetry-label">Mapas Estelares</div>
                  <div className="telemetry-value mono">{STAR_MAPS.length} Teatros</div>
                </div>
                <div className="telemetry-cell">
                  <div className="telemetry-label">Resolución</div>
                  <div className="telemetry-value mono">WEGO 1v1</div>
                </div>
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                Presiona <strong style={{ color: 'var(--cyan)' }}>Espacio</strong> durante cualquier batalla 3D para
                pausar y activar el <strong>Battle Scan</strong> con líneas de fuego, DPS y causa de destrucción.
              </div>
            </div>
          </section>

          {/* 4 Main Paths */}
          <section className="menu-paths-grid">
            <article className="path-card path-card-featured">
              <div>
                <div className="cic-row-between">
                  <div className="path-card-icon">
                    <Film size={18} />
                  </div>
                  <span className="badge badge-amber">1 Clic</span>
                </div>
                <h3>Batalla Demo Instantánea</h3>
                <p>
                  Lanza al instante el Asedio de Aurelia Prime: ~420 unidades Vaelori vs. enjambres Klyx con cámara
                  cinematográfica y Battle Scan interactivo.
                </p>
              </div>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  soundEngine.unlock();
                  soundEngine.playTurnSubmit();
                  onStartInstantDemo();
                }}
              >
                <Play size={14} />
                Ver Demo 3D
              </button>
            </article>

            <article className="path-card">
              <div>
                <div className="cic-row-between">
                  <div className="path-card-icon" style={{ color: 'var(--cyan)' }}>
                    <Swords size={18} />
                  </div>
                  <span className="badge badge-cyan">1v1 WEGO</span>
                </div>
                <h3>Conquista Galáctica</h3>
                <p>
                  Compite por 25 Puntos de Victoria capturando Planetas Artefacto, investigando tecnologías y
                  construyendo 4 flotas tácticas por turnos simultáneos.
                </p>
              </div>
              <button
                type="button"
                className="btn btn-cyan"
                onClick={() => {
                  click();
                  setShowConquestSetup(true);
                }}
              >
                <Shield size={14} />
                Configurar Partida
              </button>
            </article>

            <article className="path-card">
              <div>
                <div className="cic-row-between">
                  <div className="path-card-icon" style={{ color: 'var(--emerald)' }}>
                    <GraduationCap size={18} />
                  </div>
                  <span className="badge badge-amber mono">
                    <Star size={11} /> {academyStarsTotal}/{academyStarsMax}
                  </span>
                </div>
                <h3>Academia de Batalla</h3>
                <p>
                  12 desafíos tácticos progresivos para dominar el triángulo de counters: Flak vs Drones, Camuflaje vs
                  Artillería, Dispersión vs Torpedos y Hackeo EMP.
                </p>
              </div>
              <button
                type="button"
                className="btn btn-emerald"
                onClick={() => {
                  click();
                  onOpenAcademy();
                }}
              >
                <GraduationCap size={14} />
                Abrir Academia
              </button>
            </article>

            <article className="path-card">
              <div>
                <div className="cic-row-between">
                  <div className="path-card-icon" style={{ color: 'var(--text-primary)' }}>
                    <SlidersHorizontal size={18} />
                  </div>
                  <span className="badge">1,000+ Naves</span>
                </div>
                <h3>Simulador de Combate</h3>
                <p>
                  Sandbox libre para enfrentar cualquier facción, diseñar planos personalizados y probar escenarios
                  masivos con más de 1,000 naves y drones en GPU Instancing.
                </p>
              </div>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  click();
                  onOpenSandbox();
                }}
              >
                <Crosshair size={14} />
                Abrir Sandbox
              </button>
            </article>
          </section>

          {/* Conquest Setup Panel */}
          {showConquestSetup && (
            <section className="conquest-setup" aria-label="Configuración de Conquista Galáctica">
              <div className="cic-row-between">
                <div>
                  <h2 className="modal-title">Configurar Conquista Galáctica (1v1 WEGO)</h2>
                  <p className="modal-subtitle">
                    Elige facciones, teatro estelar y modo de juego (contra IA adaptativa o Hotseat local).
                  </p>
                </div>
                <div className="segmented">
                  <button
                    type="button"
                    className={mode === 'ai' ? 'active' : ''}
                    onClick={() => handleModeChange('ai')}
                  >
                    vs IA Táctica
                  </button>
                  <button
                    type="button"
                    className={mode === 'hotseat' ? 'active' : ''}
                    onClick={() => handleModeChange('hotseat')}
                  >
                    <span className="cic-row" style={{ gap: 5 }}>
                      <Users size={13} />
                      Hotseat 2P
                    </span>
                  </button>
                </div>
              </div>

              <div className="conquest-grid">
                {/* Player 1 */}
                <div className="setup-box">
                  <div className="cic-row-between">
                    <span className="panel-title" style={{ color: 'var(--cyan)' }}>Jugador 1 (Oeste)</span>
                    <span className="badge badge-cyan">{FACTIONS[p1Faction].shortName}</span>
                  </div>
                  <input
                    className="cic-input"
                    value={p1Name}
                    onChange={(e) => setP1Name(e.target.value)}
                    placeholder="Nombre del Almirante P1"
                  />
                  <div className="faction-pill-list">
                    {FACTION_IDS.map((fid) => {
                      const f = FACTIONS[fid];
                      return (
                        <button
                          key={fid}
                          type="button"
                          className={`faction-pill ${p1Faction === fid ? 'active' : ''}`}
                          onClick={() => {
                            click();
                            setP1Faction(fid);
                          }}
                        >
                          <div className="cic-row-between">
                            <strong style={{ fontSize: 13 }}>{f.name}</strong>
                            <span
                              style={{
                                width: 10,
                                height: 10,
                                borderRadius: 2,
                                background: f.primaryColor,
                              }}
                            />
                          </div>
                          <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{f.tagline}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Player 2 */}
                <div className="setup-box">
                  <div className="cic-row-between">
                    <span className="panel-title" style={{ color: 'var(--amber)' }}>
                      {mode === 'ai' ? 'Rival IA (Este)' : 'Jugador 2 (Este)'}
                    </span>
                    <span className="badge badge-amber">{FACTIONS[p2Faction].shortName}</span>
                  </div>
                  <input
                    className="cic-input"
                    value={p2Name}
                    onChange={(e) => setP2Name(e.target.value)}
                    placeholder={mode === 'ai' ? 'IA Comandante' : 'Nombre del Almirante P2'}
                  />
                  <div className="faction-pill-list">
                    {FACTION_IDS.map((fid) => {
                      const f = FACTIONS[fid];
                      return (
                        <button
                          key={fid}
                          type="button"
                          className={`faction-pill ${p2Faction === fid ? 'active' : ''}`}
                          onClick={() => {
                            click();
                            setP2Faction(fid);
                          }}
                        >
                          <div className="cic-row-between">
                            <strong style={{ fontSize: 13 }}>{f.name}</strong>
                            <span
                              style={{
                                width: 10,
                                height: 10,
                                borderRadius: 2,
                                background: f.primaryColor,
                              }}
                            />
                          </div>
                          <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{f.tagline}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Map selector */}
                <div className="setup-box">
                  <div className="cic-row-between">
                    <span className="panel-title">Mapa Estelar</span>
                    <span className="badge mono">Meta: 25 VP</span>
                  </div>
                  <div className="faction-pill-list">
                    {STAR_MAPS.map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        className={`map-option ${mapId === m.id ? 'active' : ''}`}
                        onClick={() => {
                          click();
                          setMapId(m.id);
                        }}
                      >
                        <div className="cic-row-between">
                          <strong style={{ fontSize: 13 }}>{m.name}</strong>
                          <span className="mono" style={{ fontSize: 11, color: 'var(--cyan)' }}>
                            {m.planets.length} planetas · {m.sectors.length} sectores
                          </span>
                        </div>
                        <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{m.description}</span>
                        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{m.recommendedDuration}</span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="cic-row-between" style={{ paddingTop: 4 }}>
                <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                  Victoria al alcanzar 25 VP controlando Planetas Artefacto (+1 VP/turno c/u) o eliminando al rival.
                </span>
                <div className="cic-row">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => {
                      click();
                      setShowConquestSetup(false);
                    }}
                  >
                    Cancelar
                  </button>
                  <button type="button" className="btn btn-primary btn-lg" onClick={handleLaunchConquest}>
                    <Play size={15} />
                    Iniciar Conquista
                  </button>
                </div>
              </div>
            </section>
          )}
        </div>
      </main>
    </div>
  );
};
