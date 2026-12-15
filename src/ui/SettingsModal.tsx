import React from 'react';
import { Monitor, Sliders, Volume2, X } from 'lucide-react';
import type { AppSettings, GraphicsQuality } from '../core/types';
import { soundEngine } from '../audio/SoundEngine';

export interface SettingsModalProps {
  settings: AppSettings;
  onUpdateSettings: (next: AppSettings) => void;
  onClose: () => void;
}

const QUALITY_OPTIONS: { id: GraphicsQuality; label: string; hint: string }[] = [
  { id: 'low', label: 'Baja', hint: 'Máximo FPS en GPUs integradas' },
  { id: 'medium', label: 'Media', hint: 'Equilibrio visual y rendimiento' },
  { id: 'ultra', label: 'Ultra', hint: 'Sombras, nebulosas y efectos completos' },
];

export const SettingsModal: React.FC<SettingsModalProps> = ({
  settings,
  onUpdateSettings,
  onClose,
}) => {
  const click = () => {
    soundEngine.unlock();
    soundEngine.playUiClick();
  };

  const update = (patch: Partial<AppSettings>) => {
    const next = { ...settings, ...patch };
    onUpdateSettings(next);
    soundEngine.applySettings({
      masterVolume: next.masterVolume,
      musicVolume: next.musicVolume,
      sfxVolume: next.sfxVolume,
    });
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
      <div className="modal-shell modal-shell-sm" role="dialog" aria-modal="true" aria-label="Configuración">
        <div className="modal-header">
          <div>
            <h2 className="modal-title cic-row">
              <Sliders size={16} color="var(--amber)" />
              Configuración del Sistema CIC
            </h2>
            <p className="modal-subtitle">Audio procedural Web Audio, calidad gráfica 3D y preferencias de cine.</p>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={() => {
              click();
              onClose();
            }}
            aria-label="Cerrar configuración"
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body cic-stack">
          <div className="panel">
            <div className="panel-header">
              <h3 className="panel-title cic-row">
                <Volume2 size={14} color="var(--cyan)" />
                Mezclador de Audio
              </h3>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => {
                  soundEngine.unlock();
                  soundEngine.playTurnSubmit();
                }}
              >
                Probar SFX
              </button>
            </div>
            <div className="panel-body cic-stack">
              <div className="settings-row">
                <div className="cic-row-between">
                  <span>Volumen Maestro</span>
                  <span className="mono" style={{ color: 'var(--amber)' }}>
                    {Math.round(settings.masterVolume * 100)}%
                  </span>
                </div>
                <input
                  className="cic-range"
                  type="range"
                  min={0}
                  max={100}
                  value={Math.round(settings.masterVolume * 100)}
                  onChange={(e) => update({ masterVolume: Number(e.target.value) / 100 })}
                />
              </div>

              <div className="settings-row">
                <div className="cic-row-between">
                  <span>Música Ambiental Espacial</span>
                  <span className="mono" style={{ color: 'var(--cyan)' }}>
                    {Math.round(settings.musicVolume * 100)}%
                  </span>
                </div>
                <input
                  className="cic-range"
                  type="range"
                  min={0}
                  max={100}
                  value={Math.round(settings.musicVolume * 100)}
                  onChange={(e) => update({ musicVolume: Number(e.target.value) / 100 })}
                />
              </div>

              <div className="settings-row">
                <div className="cic-row-between">
                  <span>Efectos de Combate y CIC (SFX)</span>
                  <span className="mono" style={{ color: 'var(--emerald)' }}>
                    {Math.round(settings.sfxVolume * 100)}%
                  </span>
                </div>
                <input
                  className="cic-range"
                  type="range"
                  min={0}
                  max={100}
                  value={Math.round(settings.sfxVolume * 100)}
                  onChange={(e) => update({ sfxVolume: Number(e.target.value) / 100 })}
                />
              </div>
            </div>
          </div>

          <div className="panel">
            <div className="panel-header">
              <h3 className="panel-title cic-row">
                <Monitor size={14} color="var(--amber)" />
                Motor 3D y Battle Cinema
              </h3>
            </div>
            <div className="panel-body cic-stack">
              <div className="settings-row">
                <div className="cic-row-between">
                  <div>
                    <div style={{ fontWeight: 600 }}>Calidad Gráfica 3D</div>
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                      {QUALITY_OPTIONS.find((q) => q.id === settings.graphicsQuality)?.hint}
                    </div>
                  </div>
                  <div className="segmented">
                    {QUALITY_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        className={settings.graphicsQuality === opt.id ? 'active' : ''}
                        onClick={() => {
                          click();
                          update({ graphicsQuality: opt.id });
                        }}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <label className="toggle-row" style={{ cursor: 'pointer' }}>
                <div>
                  <div style={{ fontWeight: 600 }}>Barras Cinematográficas (Letterbox)</div>
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    Enmarca las batallas 3D con proporción panorámica tipo película.
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={settings.showLetterbox}
                  onChange={(e) => {
                    click();
                    update({ showLetterbox: e.target.checked });
                  }}
                />
              </label>

              <label className="toggle-row" style={{ cursor: 'pointer' }}>
                <div>
                  <div style={{ fontWeight: 600 }}>Auto-Activar Battle Scan al Pausar</div>
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    Al pausar la batalla (Espacio), muestra automáticamente las cajas tácticas de telemetría.
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={settings.autoScanOnPause}
                  onChange={(e) => {
                    click();
                    update({ autoScanOnPause: e.target.checked });
                  }}
                />
              </label>
            </div>
          </div>
        </div>

        <div className="modal-footer">
          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            Los cambios se aplican y guardan automáticamente.
          </span>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              click();
              onClose();
            }}
          >
            Listo
          </button>
        </div>
      </div>
    </div>
  );
};
