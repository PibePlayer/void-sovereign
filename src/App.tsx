import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ShieldAlert, ArrowRight } from 'lucide-react';
import { soundEngine } from './audio/SoundEngine';
import { generateCameraScript } from './core/combat/director';
import { simulateBattle } from './core/combat/simulator';
import { ACADEMY_CHALLENGES, evaluateAcademyStars } from './core/data/academy';
import { FACTIONS } from './core/data/catalog';
import { SKIRMISH_PRESETS } from './core/data/presets';
import { getRecommendedDefaultQuality } from './core/mobile';
import { hashStringSeed } from './core/prng';
import { computeAiTurn } from './core/strategy/aiOpponent';
import { createNewMatch, resolveTurn } from './core/strategy/gameEngine';
import {
  AcademyChallenge,
  AppSettings,
  BattleFleetSpec,
  BattleLog,
  BattleReportSummary,
  BattleSetup,
  CameraScript,
  FactionId,
  GameState,
  PlayerId,
  TurnSubmission,
} from './core/types';
import { BattleAcademyView } from './ui/BattleAcademyView';
import { BattleCinemaView } from './ui/BattleCinemaView';
import { GalaxyMapView } from './ui/GalaxyMapView';
import { MainMenu } from './ui/MainMenu';
import { SettingsModal } from './ui/SettingsModal';
import { SkirmishSandboxView } from './ui/SkirmishSandboxView';

type ScreenId = 'menu' | 'conquest' | 'academy' | 'sandbox' | 'cinema';

interface ActiveCinemaSession {
  battleLog: BattleLog;
  cameraScript: CameraScript;
  returnScreen: Exclude<ScreenId, 'cinema'>;
  title?: string;
  subtitle?: string;
  academyStarsEarned?: 0 | 1 | 2 | 3;
}

interface HotseatHandoffState {
  nextPlayerId: PlayerId;
  heading: string;
  description: string;
}

const SETTINGS_STORAGE_KEY = 'void_sovereign_settings_v1';
const ACADEMY_STORAGE_KEY = 'void_sovereign_academy_stars_v1';
const CONQUEST_STORAGE_KEY = 'void_sovereign_saved_conquest_v1';

const DEFAULT_SETTINGS: AppSettings = {
  masterVolume: 0.8,
  musicVolume: 0.45,
  sfxVolume: 0.85,
  graphicsQuality: 'ultra',
  showLetterbox: true,
  autoScanOnPause: true,
};

function safeLoadJson<T>(key: string, fallback: T): T {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return fallback;
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function safeSaveJson(key: string, value: unknown): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota / private mode failures safely
  }
}

/**
 * Strip heavy snapshot arrays from persisted battleReports so localStorage stays tiny;
 * deterministic seeds allow instant replay regeneration on demand.
 */
function sanitizeGameStateForStorage(state: GameState): GameState {
  return {
    ...state,
    battleReports: state.battleReports.map((rep) => ({
      ...rep,
      battleLog: undefined,
    })),
  };
}

function loadSavedMatch(): GameState | null {
  const loaded = safeLoadJson<GameState | null>(CONQUEST_STORAGE_KEY, null);
  if (
    loaded &&
    typeof loaded === 'object' &&
    typeof loaded.matchId === 'string' &&
    loaded.players?.p1 &&
    loaded.players?.p2 &&
    loaded.planets
  ) {
    return loaded;
  }
  return null;
}

function buildCinemaSessionFromReport(
  report: BattleReportSummary,
  returnScreen: Exclude<ScreenId, 'cinema'>,
): ActiveCinemaSession {
  const log = report.battleLog ?? simulateBattle(report.battleSetup);
  const script = generateCameraScript(log);
  return {
    battleLog: log,
    cameraScript: script,
    returnScreen,
    title: `Batalla en ${report.planetName} — Turno ${report.turn}`,
    subtitle: `${report.battleSetup.attacker.playerName} vs. ${report.battleSetup.defender.playerName}`,
  };
}

export const App: React.FC = () => {
  const [settings, setSettings] = useState<AppSettings>(() => {
    const saved = safeLoadJson<Partial<AppSettings>>(SETTINGS_STORAGE_KEY, {});
    return {
      ...DEFAULT_SETTINGS,
      graphicsQuality: getRecommendedDefaultQuality(),
      ...saved,
    };
  });

  const [starsByChallengeId, setStarsByChallengeId] = useState<Record<string, number>>(() =>
    safeLoadJson<Record<string, number>>(ACADEMY_STORAGE_KEY, {}),
  );

  const [savedMatch, setSavedMatch] = useState<GameState | null>(() => loadSavedMatch());
  const [gameState, setGameState] = useState<GameState | null>(null);
  const [activePlayerId, setActivePlayerId] = useState<PlayerId>('p1');
  const [pendingP1Submission, setPendingP1Submission] = useState<TurnSubmission | null>(null);
  const [hotseatHandoff, setHotseatHandoff] = useState<HotseatHandoffState | null>(null);

  const [screen, setScreen] = useState<ScreenId>('menu');
  const [cinemaSession, setCinemaSession] = useState<ActiveCinemaSession | null>(null);
  const [queuedReports, setQueuedReports] = useState<BattleReportSummary[]>([]);
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);

  // Sync audio settings & persist to localStorage
  useEffect(() => {
    soundEngine.applySettings(settings);
    safeSaveJson(SETTINGS_STORAGE_KEY, settings);
  }, [settings]);

  // Unlock Web Audio and start ambient soundtrack on first user gesture (mouse, touch, or keyboard)
  useEffect(() => {
    const unlockOnce = () => {
      soundEngine.unlock();
      soundEngine.startMusic(
        screen === 'cinema' ? 'battle' : screen === 'conquest' ? 'strategy' : 'menu',
      );
      window.removeEventListener('pointerdown', unlockOnce);
      window.removeEventListener('touchstart', unlockOnce);
      window.removeEventListener('keydown', unlockOnce);
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        soundEngine.unlock();
      }
    };
    window.addEventListener('pointerdown', unlockOnce, { passive: true });
    window.addEventListener('touchstart', unlockOnce, { passive: true });
    window.addEventListener('keydown', unlockOnce, { passive: true });
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('pointerdown', unlockOnce);
      window.removeEventListener('touchstart', unlockOnce);
      window.removeEventListener('keydown', unlockOnce);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [screen]);

  // Adjust adaptive soundtrack intensity per screen
  useEffect(() => {
    const intensity =
      screen === 'cinema' ? 'battle' : screen === 'conquest' ? 'strategy' : 'menu';
    soundEngine.setMusicIntensity(intensity);
  }, [screen]);

  const persistConquestState = useCallback((next: GameState) => {
    setGameState(next);
    setSavedMatch(next);
    safeSaveJson(CONQUEST_STORAGE_KEY, sanitizeGameStateForStorage(next));
  }, []);

  // 1. Instant Demo Battle
  const handleStartInstantDemo = useCallback(() => {
    soundEngine.unlock();
    soundEngine.playTurnSubmit();
    const demo = SKIRMISH_PRESETS[0];
    const log = simulateBattle(demo.setup);
    const script = generateCameraScript(log);
    setQueuedReports([]);
    setCinemaSession({
      battleLog: log,
      cameraScript: script,
      returnScreen: 'menu',
      title: demo.name,
      subtitle: demo.subtitle,
    });
    setScreen('cinema');
  }, []);

  // 2. Galactic Conquest (New & Resume)
  const handleStartConquest = useCallback(
    (opts: {
      mapId: string;
      mode: 'ai' | 'hotseat';
      p1Faction: FactionId;
      p2Faction: FactionId;
      p1Name: string;
      p2Name: string;
    }) => {
      soundEngine.unlock();
      soundEngine.playTurnSubmit();
      const match = createNewMatch({
        mapId: opts.mapId,
        mode: opts.mode,
        p1Faction: opts.p1Faction,
        p2Faction: opts.p2Faction,
        p1Name: opts.p1Name,
        p2Name: opts.p2Name,
        seed: Date.now() & 0x7fffffff,
      });
      persistConquestState(match);
      setActivePlayerId('p1');
      setPendingP1Submission(null);
      setHotseatHandoff(null);
      setQueuedReports([]);
      setScreen('conquest');
    },
    [persistConquestState],
  );

  const handleResumeSavedMatch = useCallback(() => {
    if (!savedMatch) return;
    soundEngine.unlock();
    soundEngine.playUiClick();
    setGameState(savedMatch);
    setActivePlayerId('p1');
    setPendingP1Submission(null);
    setHotseatHandoff(null);
    setQueuedReports([]);
    setScreen('conquest');
  }, [savedMatch]);

  const handleSubmitTurn = useCallback(
    (submission: TurnSubmission) => {
      if (!gameState) return;
      soundEngine.unlock();
      soundEngine.playTurnSubmit();

      // Hotseat Mode: buffer P1 turn and show privacy handoff to P2
      if (gameState.mode === 'hotseat' && activePlayerId === 'p1') {
        setPendingP1Submission(submission);
        const p2 = gameState.players.p2;
        setHotseatHandoff({
          nextPlayerId: 'p2',
          heading: 'Turno del Jugador 2 — Ocultar órdenes anteriores',
          description: `Las órdenes de ${gameState.players.p1.name} fueron registradas de forma confidencial. Entrega el control a ${p2.name} (${FACTIONS[p2.factionId].name}) para planificar el Turno ${gameState.turn}.`,
        });
        return;
      }

      // Resolve Simultaneous WEGO Turn
      const p1Sub =
        gameState.mode === 'hotseat' && pendingP1Submission ? pendingP1Submission : submission;
      const p2Sub =
        gameState.mode === 'hotseat'
          ? submission
          : computeAiTurn(gameState, 'p2');

      const result = resolveTurn(gameState, p1Sub, p2Sub);
      persistConquestState(result.nextState);
      setPendingP1Submission(null);
      setActivePlayerId('p1');

      if (result.newBattles.length > 0) {
        const [first, ...rest] = result.newBattles;
        setQueuedReports(rest);
        setCinemaSession(buildCinemaSessionFromReport(first, 'conquest'));
        setScreen('cinema');
      } else if (gameState.mode === 'hotseat' && result.nextState.winner === null) {
        const p1 = result.nextState.players.p1;
        setHotseatHandoff({
          nextPlayerId: 'p1',
          heading: `Turno ${result.nextState.turn} listo — Turno de ${p1.name}`,
          description: `El turno anterior se resolvió sin combates espaciales. Entrega el control a ${p1.name} (${FACTIONS[p1.factionId].name}).`,
        });
      }
    },
    [activePlayerId, gameState, pendingP1Submission, persistConquestState],
  );

  const handleWatchBattle = useCallback((report: BattleReportSummary) => {
    soundEngine.unlock();
    soundEngine.playUiClick();
    setQueuedReports([]);
    setCinemaSession(buildCinemaSessionFromReport(report, 'conquest'));
    setScreen('cinema');
  }, []);

  // 3. Battle Academy
  const handleLaunchChallenge = useCallback(
    (challenge: AcademyChallenge, playerSpec: BattleFleetSpec, spentCredits: number) => {
      soundEngine.unlock();
      soundEngine.playTurnSubmit();

      const seed = hashStringSeed(
        `${challenge.id}:${playerSpec.factionId}:${JSON.stringify(playerSpec.stacks)}`,
      );
      const setup: BattleSetup = {
        id: `academy-${challenge.id}-${seed}`,
        seed,
        planetName: challenge.title,
        planetColor: FACTIONS[challenge.playerFactionId].primaryColor,
        nebulaSeed: (seed ^ 0x45d9f3b) >>> 0,
        attacker: {
          ...playerSpec,
          side: 'attacker',
        },
        defender: {
          ...challenge.enemyFleet,
          side: 'defender',
        },
      };

      const log = simulateBattle(setup);
      const script = generateCameraScript(log);
      const stars = evaluateAcademyStars(challenge, spentCredits, log);

      setStarsByChallengeId((prev) => {
        const best = Math.max(prev[challenge.id] ?? 0, stars);
        if (best === prev[challenge.id]) return prev;
        const next = { ...prev, [challenge.id]: best };
        safeSaveJson(ACADEMY_STORAGE_KEY, next);
        return next;
      });

      setQueuedReports([]);
      setCinemaSession({
        battleLog: log,
        cameraScript: script,
        returnScreen: 'academy',
        title: `Academia: ${challenge.title}`,
        subtitle: challenge.subtitle,
        academyStarsEarned: stars,
      });
      setScreen('cinema');
    },
    [],
  );

  // 4. Skirmish Sandbox
  const handleLaunchSandboxBattle = useCallback((setup: BattleSetup) => {
    soundEngine.unlock();
    soundEngine.playTurnSubmit();
    const log = simulateBattle(setup);
    const script = generateCameraScript(log);
    setQueuedReports([]);
    setCinemaSession({
      battleLog: log,
      cameraScript: script,
      returnScreen: 'sandbox',
      title: `Simulación: ${setup.planetName}`,
      subtitle: `${setup.attacker.playerName} vs. ${setup.defender.playerName}`,
    });
    setScreen('cinema');
  }, []);

  // Closing BattleCinemaView advances queued Conquest battles or returns to originating screen
  const handleCloseCinema = useCallback(() => {
    if (queuedReports.length > 0) {
      const [nextReport, ...rest] = queuedReports;
      setQueuedReports(rest);
      setCinemaSession(buildCinemaSessionFromReport(nextReport, 'conquest'));
      return;
    }

    const returnTo = cinemaSession?.returnScreen ?? 'menu';
    setCinemaSession(null);
    setScreen(returnTo);

    if (
      returnTo === 'conquest' &&
      gameState?.mode === 'hotseat' &&
      gameState.winner === null
    ) {
      const p1 = gameState.players.p1;
      setHotseatHandoff({
        nextPlayerId: 'p1',
        heading: `Turno ${gameState.turn} — Turno de ${p1.name}`,
        description: `Combates resueltos. Entrega el control a ${p1.name} (${FACTIONS[p1.factionId].name}) para emitir las órdenes del nuevo turno.`,
      });
    }
  }, [cinemaSession, gameState, queuedReports]);

  const academyStarsTotal = useMemo(() => {
    let sum = 0;
    for (const ch of ACADEMY_CHALLENGES) {
      sum += Math.max(0, Math.min(3, starsByChallengeId[ch.id] ?? 0));
    }
    return sum;
  }, [starsByChallengeId]);

  const academyStarsMax = ACADEMY_CHALLENGES.length * 3;

  return (
    <>
      {screen === 'menu' && (
        <MainMenu
          onStartInstantDemo={handleStartInstantDemo}
          onStartConquest={handleStartConquest}
          onOpenAcademy={() => {
            soundEngine.unlock();
            soundEngine.playUiClick();
            setScreen('academy');
          }}
          onOpenSandbox={() => {
            soundEngine.unlock();
            soundEngine.playUiClick();
            setScreen('sandbox');
          }}
          onOpenSettings={() => setSettingsOpen(true)}
          hasSavedMatch={savedMatch !== null}
          onResumeSavedMatch={handleResumeSavedMatch}
          academyStarsTotal={academyStarsTotal}
          academyStarsMax={academyStarsMax}
        />
      )}

      {screen === 'conquest' && gameState && !hotseatHandoff && (
        <GalaxyMapView
          gameState={gameState}
          activePlayerId={activePlayerId}
          onSubmitTurn={handleSubmitTurn}
          onWatchBattle={handleWatchBattle}
          onOpenSettings={() => setSettingsOpen(true)}
          onExitToMenu={() => {
            soundEngine.playUiClick();
            setHotseatHandoff(null);
            setScreen('menu');
          }}
        />
      )}

      {screen === 'conquest' && gameState && hotseatHandoff && (
        <div className="handoff-screen" data-testid="hotseat-handoff">
          <div className="handoff-card">
            <ShieldAlert size={36} color="#e8a838" />
            <div className="handoff-eyebrow">
              MODO HOTSEAT 1v1 · TURNO {gameState.turn}
            </div>
            <h2 className="handoff-title">{hotseatHandoff.heading}</h2>
            <p className="handoff-desc">{hotseatHandoff.description}</p>
            <div className="handoff-actions">
              <button
                type="button"
                className="cinema-btn cinema-btn-primary"
                style={{ height: 40, padding: '0 20px', fontSize: 13 }}
                onClick={() => {
                  soundEngine.playUiClick();
                  setActivePlayerId(hotseatHandoff.nextPlayerId);
                  setHotseatHandoff(null);
                }}
              >
                <span>
                  Comenzar Turno de {gameState.players[hotseatHandoff.nextPlayerId].name}
                </span>
                <ArrowRight size={15} />
              </button>
            </div>
          </div>
        </div>
      )}

      {screen === 'academy' && (
        <BattleAcademyView
          starsByChallengeId={starsByChallengeId}
          onLaunchChallenge={handleLaunchChallenge}
          onBackToMenu={() => {
            soundEngine.playUiClick();
            setScreen('menu');
          }}
          onOpenSettings={() => setSettingsOpen(true)}
        />
      )}

      {screen === 'sandbox' && (
        <SkirmishSandboxView
          onLaunchBattle={handleLaunchSandboxBattle}
          onBackToMenu={() => {
            soundEngine.playUiClick();
            setScreen('menu');
          }}
          onOpenSettings={() => setSettingsOpen(true)}
        />
      )}

      {screen === 'cinema' && cinemaSession && (
        <BattleCinemaView
          battleLog={cinemaSession.battleLog}
          cameraScript={cinemaSession.cameraScript}
          settings={settings}
          title={cinemaSession.title}
          subtitle={cinemaSession.subtitle}
          academyStarsEarned={cinemaSession.academyStarsEarned}
          onOpenSettings={() => setSettingsOpen(true)}
          onClose={handleCloseCinema}
        />
      )}

      {settingsOpen && (
        <SettingsModal
          settings={settings}
          onUpdateSettings={setSettings}
          onClose={() => setSettingsOpen(false)}
        />
      )}
    </>
  );
};
