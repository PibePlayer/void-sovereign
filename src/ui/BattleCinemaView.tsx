import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Award,
  Camera,
  Crosshair,
  Download,
  Eye,
  Film,
  Pause,
  Play,
  Radar,
  RotateCcw,
  Settings,
  Shield,
  Skull,
  Sparkles,
  Star,
  Target,
  Video,
  X,
} from 'lucide-react';
import { soundEngine } from '../audio/SoundEngine';
import { FACTIONS, HULLS, SPECIALS, WEAPONS } from '../core/data/catalog';
import {
  AppSettings,
  BattleEntityMeta,
  BattleLog,
  BattleSnapshot,
  CameraScript,
  CameraShot,
  ProjectedShipMarker,
  TimelineBeat,
} from '../core/types';
import {
  BattleViewport3D,
  UltraPreRenderProgress,
  UltraPreRenderResult,
} from '../renderer/BattleViewport3D';

declare global {
  interface Window {
    voidSovereignDesktop?: {
      isElectron: boolean;
      platform: string;
      saveVideoClip: (
        buffer: ArrayBuffer | Uint8Array,
        suggestedName: string,
      ) => Promise<{ saved: boolean; filePath?: string; error?: string }>;
    };
  }
}

export interface BattleCinemaViewProps {
  battleLog: BattleLog;
  cameraScript: CameraScript;
  settings: AppSettings;
  title?: string;
  subtitle?: string;
  academyStarsEarned?: 0 | 1 | 2 | 3;
  onOpenSettings: () => void;
  onClose: () => void;
  onReplayEnded?: () => void;
}

interface LiveEntityTelemetry {
  hp: number;
  shield: number;
  subsystems: [number, number, number, number];
  alive: boolean;
  cloaked: boolean;
  hacked: boolean;
  targetId: string | null;
}

interface PreRenderPreset {
  id: '1080p60' | '1440p60' | '4k30';
  label: string;
  badge: string;
  desc: string;
  width: number;
  height: number;
  fps: number;
  bitrate: number;
}

const PRE_RENDER_PRESETS: readonly PreRenderPreset[] = [
  {
    id: '1080p60',
    label: '1080p · 60 FPS Cine Ultra',
    badge: 'RECOMENDADO',
    desc: '1920×1080 · 8× MSAA HDR · Sombras 2K · 14 Mbps VP9 · Cero saltos de fotograma',
    width: 1920,
    height: 1080,
    fps: 60,
    bitrate: 14_000_000,
  },
  {
    id: '1440p60',
    label: '1440p · 60 FPS QHD Master',
    badge: 'ALTA DEFINICIÓN',
    desc: '2560×1440 · 8× MSAA HDR · Máxima densidad VFX · 20 Mbps VP9',
    width: 2560,
    height: 1440,
    fps: 60,
    bitrate: 20_000_000,
  },
  {
    id: '4k30',
    label: '4K UHD · 30 FPS Master',
    badge: 'ARCHIVO 4K',
    desc: '3840×2160 · 8× MSAA HDR · Detalle máximo de blindaje y rayos · 26 Mbps VP9',
    width: 3840,
    height: 2160,
    fps: 30,
    bitrate: 26_000_000,
  },
];

interface LiveFleetStrength {
  attackerShips: number;
  attackerInitialShips: number;
  attackerValue: number;
  attackerInitialValue: number;
  attackerDrones: number;
  defenderShips: number;
  defenderInitialShips: number;
  defenderValue: number;
  defenderInitialValue: number;
  defenderDrones: number;
}

const PLAYBACK_SPEEDS = [0.25, 0.5, 1, 2] as const;

function formatTime(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatPreciseTime(sec: number): string {
  const safe = Math.max(0, sec);
  const m = Math.floor(safe / 60);
  const s = (safe % 60).toFixed(1).padStart(4, '0');
  return `${String(m).padStart(2, '0')}:${s}`;
}

function formatActRoman(act: 1 | 2 | 3): string {
  if (act === 1) return 'ACTO I';
  if (act === 2) return 'ACTO II';
  return 'ACTO III';
}

function formatQualityLabel(q: AppSettings['graphicsQuality']): string {
  if (q === 'low') return 'BAJA';
  if (q === 'medium') return 'MEDIA';
  return 'ULTRA';
}

function localizeBeatLabel(beat: TimelineBeat): string {
  switch (beat.eventType) {
    case 'warp_in':
      return beat.label.replace(/^Warp-In over /i, 'Despliegue FTL: ');
    case 'drone_launch':
      return beat.label
        .replace(/^Drone Swarm Launch/i, 'Enjambre Klyx')
        .replace(/autonomous units/i, 'drones');
    case 'first_contact':
      return beat.label === 'First Contact'
        ? 'Primer Contacto'
        : `Primer Contacto: ${beat.label.replace(/^First Contact:?\s*/i, '')}`;
    case 'cloak_reveal':
      return beat.label
        .replace(/^Cloak Reveal:\s*/i, 'Emboscada: ')
        .replace(/^Cloaked Wing Revealed$/i, 'Emboscada Camuflada');
    case 'module_destroyed':
      return beat.label
        .replace(/Engines destroyed/i, 'Motores destruidos')
        .replace(/Weapons destroyed/i, 'Armamento destruido')
        .replace(/Shield Gen destroyed/i, 'Gen. Escudos destruido')
        .replace(/Special Pod destroyed/i, 'Módulo Especial destruido');
    case 'capital_destroyed':
      return beat.label
        .replace(/^Capital Destroyed:\s*/i, 'Buque Capital Destruido: ')
        .replace(/^Capital Ship Destroyed$/i, 'Buque Capital Destruido');
    case 'battle_end':
      return beat.label
        .replace(/^Battle Concluded — /i, 'Fin del Combate — ')
        .replace(/Victory$/i, 'Victoria')
        .replace(/Mutual Draw$/i, 'Empate Mutuo');
    default:
      return beat.label;
  }
}

function findBracketingSnapshots(
  snapshots: BattleSnapshot[],
  timeSec: number,
): { snapA: BattleSnapshot; snapB: BattleSnapshot; alpha: number } | null {
  if (snapshots.length === 0) return null;
  if (timeSec <= snapshots[0].time) {
    return { snapA: snapshots[0], snapB: snapshots[0], alpha: 0 };
  }
  const last = snapshots[snapshots.length - 1];
  if (timeSec >= last.time) {
    return { snapA: last, snapB: last, alpha: 0 };
  }

  let lo = 0;
  let hi = snapshots.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (snapshots[mid].time <= timeSec) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const snapA = snapshots[lo];
  const snapB = snapshots[hi];
  const span = snapB.time - snapA.time;
  const alpha = span > 1e-5 ? Math.max(0, Math.min(1, (timeSec - snapA.time) / span)) : 0;
  return { snapA, snapB, alpha };
}

function getLiveEntityTelemetry(
  log: BattleLog,
  entityIndex: number,
  timeSec: number,
): LiveEntityTelemetry | null {
  const meta = log.entities[entityIndex];
  if (!meta) return null;
  const bracket = findBracketingSnapshots(log.snapshots, timeSec);
  if (!bracket) return null;

  const { snapA, snapB, alpha } = bracket;
  const fA = snapA.entities[entityIndex];
  const fB = snapB.entities[entityIndex];
  if (!fA && !fB) return null;

  const a = fA ?? fB;
  const b = fB ?? fA;
  const spawned = timeSec >= meta.spawnTime;
  const dead = meta.deathTime !== null && timeSec >= meta.deathTime;
  const alive = spawned && !dead && (alpha < 0.5 ? a.alive : b.alive);

  const subA = a.subsystems ?? [100, 100, 100, 100];
  const subB = b.subsystems ?? subA;
  const subsystems: [number, number, number, number] = alive
    ? [
        Math.round(subA[0] + (subB[0] - subA[0]) * alpha),
        Math.round(subA[1] + (subB[1] - subA[1]) * alpha),
        Math.round(subA[2] + (subB[2] - subA[2]) * alpha),
        Math.round(subA[3] + (subB[3] - subA[3]) * alpha),
      ]
    : [0, 0, 0, 0];

  return {
    hp: alive ? a.hp + (b.hp - a.hp) * alpha : 0,
    shield: alive ? a.shield + (b.shield - a.shield) * alpha : 0,
    subsystems,
    alive,
    cloaked: alive ? (alpha < 0.5 ? a.cloaked : b.cloaked) : false,
    hacked: alive ? (alpha < 0.5 ? a.hacked : b.hacked) : false,
    targetId: alive ? (alpha < 0.5 ? a.targetId : b.targetId) : null,
  };
}

function computeLiveFleetStrength(
  log: BattleLog,
  timeSec: number,
  initial: {
    attackerShips: number;
    attackerValue: number;
    defenderShips: number;
    defenderValue: number;
  },
): LiveFleetStrength {
  const bracket = findBracketingSnapshots(log.snapshots, timeSec);
  if (!bracket) {
    return {
      attackerShips: initial.attackerShips,
      attackerInitialShips: initial.attackerShips,
      attackerValue: initial.attackerValue,
      attackerInitialValue: initial.attackerValue,
      attackerDrones: 0,
      defenderShips: initial.defenderShips,
      defenderInitialShips: initial.defenderShips,
      defenderValue: initial.defenderValue,
      defenderInitialValue: initial.defenderValue,
      defenderDrones: 0,
    };
  }

  const snap = bracket.alpha < 0.5 ? bracket.snapA : bracket.snapB;
  let attackerShips = 0;
  let attackerValue = 0;
  let attackerDrones = 0;
  let defenderShips = 0;
  let defenderValue = 0;
  let defenderDrones = 0;

  const count = Math.min(log.entities.length, snap.entities.length);
  for (let i = 0; i < count; i++) {
    const meta = log.entities[i];
    const frame = snap.entities[i];
    const alive =
      frame.alive &&
      timeSec >= meta.spawnTime &&
      (meta.deathTime === null || timeSec < meta.deathTime);
    if (!alive) continue;

    if (meta.isDrone) {
      if (meta.side === 'attacker') attackerDrones += meta.squadronSize;
      else defenderDrones += meta.squadronSize;
    } else if (meta.side === 'attacker') {
      attackerShips += 1;
      attackerValue += meta.cost;
    } else {
      defenderShips += 1;
      defenderValue += meta.cost;
    }
  }

  return {
    attackerShips,
    attackerInitialShips: initial.attackerShips,
    attackerValue,
    attackerInitialValue: initial.attackerValue,
    attackerDrones,
    defenderShips,
    defenderInitialShips: initial.defenderShips,
    defenderValue,
    defenderInitialValue: initial.defenderValue,
    defenderDrones,
  };
}

function sanitizeFilename(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'void-sovereign-battle'
  );
}

export const BattleCinemaView: React.FC<BattleCinemaViewProps> = ({
  battleLog,
  cameraScript,
  settings,
  title,
  subtitle,
  academyStarsEarned,
  onOpenSettings,
  onClose,
  onReplayEnded,
}) => {
  const canvasHostRef = useRef<HTMLDivElement | null>(null);
  const scrubberRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<BattleViewport3D | null>(null);

  const [timeSec, setTimeSec] = useState<number>(0);
  const [playing, setPlaying] = useState<boolean>(true);
  const [speed, setSpeed] = useState<number>(1);
  const [cameraMode, setCameraMode] = useState<'cinematic' | 'free'>('cinematic');
  const [currentShot, setCurrentShot] = useState<CameraShot | null>(
    cameraScript.shots[0] ?? null,
  );
  const [scannerActive, setScannerActive] = useState<boolean>(false);
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null);
  const [followEntityId, setFollowEntityId] = useState<string | null>(null);
  const [markers, setMarkers] = useState<ProjectedShipMarker[]>([]);
  const [hoveredBeat, setHoveredBeat] = useState<TimelineBeat | null>(null);
  const [showSummary, setShowSummary] = useState<boolean>(false);
  const [exportingPct, setExportingPct] = useState<number | null>(null);
  const [exportToast, setExportToast] = useState<{ text: string; error?: boolean } | null>(null);

  // Offline Ultra Pre-Render Studio & Synchronized Video Playback state
  const [showPreRenderModal, setShowPreRenderModal] = useState<boolean>(false);
  const [selectedPresetId, setSelectedPresetId] = useState<PreRenderPreset['id']>('1080p60');
  const [preRenderProgress, setPreRenderProgress] = useState<UltraPreRenderProgress | null>(null);
  const [preRenderedClip, setPreRenderedClip] = useState<
    (UltraPreRenderResult & { objectUrl: string }) | null
  >(null);
  const [ultraVideoMode, setUltraVideoMode] = useState<boolean>(false);
  const ultraVideoRef = useRef<HTMLVideoElement | null>(null);
  const lastVideoEventTimeRef = useRef<number>(-0.001);

  // Refs synced for 60 FPS callbacks without re-creating viewport
  const scannerActiveRef = useRef(scannerActive);
  scannerActiveRef.current = scannerActive;
  const selectedEntityIdRef = useRef(selectedEntityId);
  selectedEntityIdRef.current = selectedEntityId;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const onReplayEndedRef = useRef(onReplayEnded);
  onReplayEndedRef.current = onReplayEnded;
  const playingRef = useRef(playing);
  playingRef.current = playing;
  const wasPlayingRef = useRef(false);
  const isExportingRef = useRef(false);
  const lastHudSyncMsRef = useRef(0);
  const lastShotIdRef = useRef<string | null>(null);
  const pointerDownPosRef = useRef<{ x: number; y: number } | null>(null);
  const isScrubbingRef = useRef(false);

  const entityLookup = useMemo(() => {
    const map = new Map<string, { meta: BattleEntityMeta; index: number }>();
    for (let i = 0; i < battleLog.entities.length; i++) {
      map.set(battleLog.entities[i].id, { meta: battleLog.entities[i], index: i });
    }
    return map;
  }, [battleLog]);

  const initialTotals = useMemo(() => {
    let attackerShips = 0;
    let attackerValue = 0;
    let defenderShips = 0;
    let defenderValue = 0;
    for (const e of battleLog.entities) {
      if (e.isDrone) continue;
      if (e.side === 'attacker') {
        attackerShips += 1;
        attackerValue += e.cost;
      } else {
        defenderShips += 1;
        defenderValue += e.cost;
      }
    }
    return { attackerShips, attackerValue, defenderShips, defenderValue };
  }, [battleLog]);

  const liveStrength = useMemo(
    () => computeLiveFleetStrength(battleLog, timeSec, initialTotals),
    [battleLog, timeSec, initialTotals],
  );

  // Initialize Three.js BattleViewport3D on mount / battle change
  useEffect(() => {
    const container = canvasHostRef.current;
    if (!container) return;

    wasPlayingRef.current = false;
    lastHudSyncMsRef.current = 0;
    lastShotIdRef.current = null;
    setShowSummary(false);
    setSelectedEntityId(null);
    setFollowEntityId(null);
    setMarkers([]);
    setTimeSec(0);
    setCameraMode('cinematic');
    setSpeed(1);

    const viewport = new BattleViewport3D(container, {
      onBattleEvents: (events) => {
        for (const ev of events) {
          soundEngine.playBattleEvent(ev);
        }
      },
      onFrameUpdate: (t, isPlayingNow, shot, projectedMarkers) => {
        const now = performance.now();

        // Detect natural end of playback
        if (
          wasPlayingRef.current &&
          !isPlayingNow &&
          t >= battleLog.duration - 0.08 &&
          !isExportingRef.current
        ) {
          setShowSummary(true);
          onReplayEndedRef.current?.();
        }
        wasPlayingRef.current = isPlayingNow;

        // 60 FPS Battle Scan markers when Scanner or selection is active
        if (scannerActiveRef.current || selectedEntityIdRef.current !== null) {
          setMarkers(projectedMarkers);
        }

        // Update shot immediately on camera cut
        const shotId = shot?.id ?? null;
        if (shotId !== lastShotIdRef.current) {
          lastShotIdRef.current = shotId;
          setCurrentShot(shot);
        }

        // Sync playing boolean immediately on transition
        if (playingRef.current !== isPlayingNow) {
          playingRef.current = isPlayingNow;
          setPlaying(isPlayingNow);
        }

        // Throttle numeric timeline & telemetry updates to ~20 Hz while playing
        if (!isPlayingNow || now - lastHudSyncMsRef.current >= 50 || t >= battleLog.duration) {
          lastHudSyncMsRef.current = now;
          setTimeSec(t);
        }
      },
    });

    viewportRef.current = viewport;
    viewport.setQuality(settingsRef.current.graphicsQuality);
    viewport.loadBattle(battleLog, cameraScript);
    viewport.play();

    return () => {
      viewport.dispose();
      viewportRef.current = null;
    };
  }, [battleLog, cameraScript]);

  // Propagate graphics quality changes live without reloading battle
  useEffect(() => {
    viewportRef.current?.setQuality(settings.graphicsQuality);
  }, [settings.graphicsQuality]);

  // Clear markers array when both scanner and selection are turned off
  useEffect(() => {
    if (!scannerActive && !selectedEntityId) {
      setMarkers([]);
    }
  }, [scannerActive, selectedEntityId]);

  const toggleScanner = useCallback(() => {
    soundEngine.unlock();
    setScannerActive((prev) => {
      const next = !prev;
      soundEngine.playScannerToggle(next);
      return next;
    });
  }, []);

  const selectEntity = useCallback((entityId: string | null, activateScanner = true) => {
    soundEngine.unlock();
    setSelectedEntityId(entityId);
    viewportRef.current?.setSelectedEntity(entityId);
    if (entityId) {
      soundEngine.playShipSelect();
      if (activateScanner && !scannerActiveRef.current) {
        setScannerActive(true);
      }
    } else {
      setFollowEntityId(null);
      viewportRef.current?.focusEntity(null);
    }
  }, []);

  // Cleanup pre-rendered object URL on battle change or unmount
  useEffect(() => {
    return () => {
      if (preRenderedClip?.objectUrl) {
        URL.revokeObjectURL(preRenderedClip.objectUrl);
      }
    };
  }, [preRenderedClip]);

  // Reset pre-rendered video when loading a new battle
  useEffect(() => {
    setUltraVideoMode(false);
    setPreRenderedClip((prev) => {
      if (prev?.objectUrl) URL.revokeObjectURL(prev.objectUrl);
      return null;
    });
  }, [battleLog.id]);

  // Sync Battle Scan overlay & SoundEngine live on top of pre-rendered Ultra <video> playback!
  useEffect(() => {
    if (!ultraVideoMode || !preRenderedClip) return;
    let rafId = 0;
    const timeline = preRenderedClip.videoToSimTimeline;

    const mapVideoToSim = (videoTime: number): number => {
      const idx = Math.max(0, Math.min(timeline.length - 1, Math.floor(videoTime * 10)));
      return timeline[idx] ?? Math.min(battleLog.duration, videoTime);
    };

    const step = () => {
      const vid = ultraVideoRef.current;
      const vp = viewportRef.current;
      if (vid && vp) {
        const simT = mapVideoToSim(vid.currentTime);
        setTimeSec(simT);
        setPlaying(!vid.paused && !vid.ended);

        // Trigger synchronized procedural SoundEngine cues while playing
        if (!vid.paused && simT > lastVideoEventTimeRef.current) {
          const fromT = lastVideoEventTimeRef.current;
          for (const ev of battleLog.events) {
            if (ev.time > fromT && ev.time <= simT) {
              soundEngine.playBattleEvent(ev);
            }
            if (ev.time > simT) break;
          }
          lastVideoEventTimeRef.current = simT;
        } else if (simT < lastVideoEventTimeRef.current - 0.1) {
          lastVideoEventTimeRef.current = simT;
        }

        // Sync Battle Scan projected markers directly over the pre-rendered video!
        if (scannerActiveRef.current || selectedEntityIdRef.current !== null) {
          const synced = vp.syncExternalPlaybackTime(simT);
          setMarkers(synced.markers);
          if (synced.shot && synced.shot.id !== lastShotIdRef.current) {
            lastShotIdRef.current = synced.shot.id;
            setCurrentShot(synced.shot);
          }
        }
      }
      rafId = requestAnimationFrame(step);
    };

    rafId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafId);
  }, [battleLog, preRenderedClip, ultraVideoMode]);

  const togglePlayPause = useCallback(() => {
    soundEngine.unlock();
    if (ultraVideoMode && ultraVideoRef.current) {
      const vid = ultraVideoRef.current;
      if (vid.paused || vid.ended) {
        if (vid.ended) {
          vid.currentTime = 0;
          lastVideoEventTimeRef.current = -0.001;
        }
        setShowSummary(false);
        void vid.play();
        setPlaying(true);
      } else {
        vid.pause();
        setPlaying(false);
        if (settingsRef.current.autoScanOnPause && !scannerActiveRef.current) {
          setScannerActive(true);
          soundEngine.playScannerToggle(true);
        }
      }
      return;
    }

    const vp = viewportRef.current;
    if (!vp) return;
    if (playingRef.current) {
      vp.pause();
      if (settingsRef.current.autoScanOnPause && !scannerActiveRef.current) {
        setScannerActive(true);
        soundEngine.playScannerToggle(true);
      }
    } else {
      setShowSummary(false);
      vp.play();
    }
  }, [ultraVideoMode]);

  const handleSeek = useCallback(
    (targetTime: number) => {
      const clamped = Math.max(0, Math.min(battleLog.duration, targetTime));
      if (clamped < battleLog.duration - 0.15) {
        setShowSummary(false);
      }
      if (ultraVideoMode && ultraVideoRef.current && preRenderedClip) {
        // Binary search videoToSimTimeline for matching video timestamp
        const tl = preRenderedClip.videoToSimTimeline;
        let lo = 0;
        let hi = tl.length - 1;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (tl[mid] < clamped) lo = mid + 1;
          else hi = mid;
        }
        ultraVideoRef.current.currentTime = lo / 10;
        lastVideoEventTimeRef.current = clamped;
        const synced = viewportRef.current?.syncExternalPlaybackTime(clamped);
        if (synced) {
          setMarkers(synced.markers);
          if (synced.shot) setCurrentShot(synced.shot);
        }
        setTimeSec(clamped);
        return;
      }
      const vp = viewportRef.current;
      if (!vp) return;
      vp.seek(clamped);
      setTimeSec(clamped);
    },
    [battleLog.duration, preRenderedClip, ultraVideoMode],
  );

  const handleRewind10 = useCallback(() => {
    soundEngine.playUiClick();
    handleSeek(timeSec - 10);
  }, [handleSeek, timeSec]);

  const handleSpeedChange = useCallback(
    (mult: number) => {
      soundEngine.playUiClick();
      setSpeed(mult);
      if (ultraVideoMode && ultraVideoRef.current) {
        ultraVideoRef.current.playbackRate = mult;
      }
      viewportRef.current?.setSpeed(mult);
    },
    [ultraVideoMode],
  );

  const handleToggleCameraMode = useCallback(() => {
    soundEngine.playUiClick();
    setCameraMode((prev) => {
      const next = prev === 'cinematic' ? 'free' : 'cinematic';
      viewportRef.current?.setCameraMode(next);
      return next;
    });
  }, []);

  const handleToggleFollow = useCallback((entityId: string) => {
    soundEngine.playUiClick();
    setFollowEntityId((prev) => {
      const next = prev === entityId ? null : entityId;
      viewportRef.current?.focusEntity(next);
      return next;
    });
  }, []);

  // Keyboard shortcuts: Space (play/pause + auto-scan), S (toggle scanner), Esc (dismiss)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if (e.code === 'Space') {
        e.preventDefault();
        togglePlayPause();
      } else if (e.key === 's' || e.key === 'S') {
        e.preventDefault();
        toggleScanner();
      } else if (e.key === 'Escape') {
        if (showSummary) {
          setShowSummary(false);
        } else if (selectedEntityIdRef.current) {
          selectEntity(null, false);
        } else if (scannerActiveRef.current) {
          toggleScanner();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectEntity, showSummary, togglePlayPause, toggleScanner]);

  // Canvas ship click picking (distinguish click from Free Cam drag)
  const handleCanvasPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    pointerDownPosRef.current = { x: e.clientX, y: e.clientY };
  }, []);

  const handleCanvasPointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || !pointerDownPosRef.current) return;
      const dx = e.clientX - pointerDownPosRef.current.x;
      const dy = e.clientY - pointerDownPosRef.current.y;
      pointerDownPosRef.current = null;
      if (Math.hypot(dx, dy) > 6) return;

      const pickedId = viewportRef.current?.pickShipAt(e.clientX, e.clientY) ?? null;
      if (pickedId) {
        selectEntity(pickedId, true);
      }
    },
    [selectEntity],
  );

  // Scrubber pointer drag
  const seekFromClientX = useCallback(
    (clientX: number) => {
      const el = scrubberRef.current;
      if (!el || battleLog.duration <= 0) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      handleSeek(frac * battleLog.duration);
    },
    [battleLog.duration, handleSeek],
  );

  const handleScrubberPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      isScrubbingRef.current = true;
      seekFromClientX(e.clientX);

      const onMove = (ev: PointerEvent) => {
        if (isScrubbingRef.current) {
          seekFromClientX(ev.clientX);
        }
      };
      const onUp = () => {
        isScrubbingRef.current = false;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [seekFromClientX],
  );

  const saveBlobToDisk = useCallback(
    async (blob: Blob, suffix = '') => {
      const suggestedName = `${sanitizeFilename(battleLog.setup.planetName)}-${battleLog.seed}${suffix}.webm`;
      if (window.voidSovereignDesktop?.saveVideoClip) {
        const buffer = await blob.arrayBuffer();
        const res = await window.voidSovereignDesktop.saveVideoClip(buffer, suggestedName);
        if (res.saved) {
          setExportToast({ text: `Video guardado: ${res.filePath ?? suggestedName}` });
        } else if (res.error) {
          setExportToast({ text: `Error al guardar video: ${res.error}`, error: true });
        } else {
          setExportToast({ text: 'Exportación cancelada.' });
        }
      } else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = suggestedName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 5000);
        setExportToast({ text: `Video descargado: ${suggestedName}` });
      }
    },
    [battleLog],
  );

  // Deterministic Offline Ultra Pre-Render
  const handleStartPreRender = useCallback(async () => {
    const vp = viewportRef.current;
    if (!vp || isExportingRef.current) return;
    const preset = PRE_RENDER_PRESETS.find((p) => p.id === selectedPresetId) ?? PRE_RENDER_PRESETS[0];

    soundEngine.playUiClick();
    isExportingRef.current = true;
    setUltraVideoMode(false);
    setShowSummary(false);
    setExportToast(null);
    setPreRenderProgress({
      frame: 0,
      totalFrames: Math.max(1, Math.ceil(battleLog.duration * preset.fps)),
      pct: 0,
      elapsedSec: 0,
      etaSec: 0,
      simTimeSec: 0,
    });

    try {
      const result = await vp.preRenderUltraClip(
        {
          width: preset.width,
          height: preset.height,
          fps: preset.fps,
          bitrate: preset.bitrate,
        },
        (progress) => {
          setPreRenderProgress(progress);
        },
      );

      const objectUrl = URL.createObjectURL(result.blob);
      setPreRenderedClip((prev) => {
        if (prev?.objectUrl) URL.revokeObjectURL(prev.objectUrl);
        return { ...result, objectUrl };
      });
      setExportToast({
        text: `Pre-render Ultra (${preset.width}×${preset.height} @ ${preset.fps}fps) completado. ¡Listo para ver o guardar!`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setExportToast({ text: msg, error: !msg.toLowerCase().includes('cancelado') });
    } finally {
      isExportingRef.current = false;
      setPreRenderProgress(null);
    }
  }, [battleLog.duration, selectedPresetId]);

  const handleCancelPreRender = useCallback(() => {
    soundEngine.playUiClick();
    viewportRef.current?.cancelPreRender();
  }, []);

  const handleEnterUltraVideoPlayer = useCallback(() => {
    if (!preRenderedClip) return;
    soundEngine.playUiClick();
    viewportRef.current?.pause();
    setShowPreRenderModal(false);
    setCameraMode('cinematic');
    setUltraVideoMode(true);
    lastVideoEventTimeRef.current = -0.001;
    window.setTimeout(() => {
      const vid = ultraVideoRef.current;
      if (vid) {
        vid.currentTime = 0;
        vid.playbackRate = speed;
        void vid.play();
        setPlaying(true);
      }
    }, 40);
  }, [preRenderedClip, speed]);

  // Export WebM clip (Electron native Save dialog OR browser download)
  const handleExportWebM = useCallback(async () => {
    const vp = viewportRef.current;
    if (!vp || isExportingRef.current) return;
    soundEngine.playUiClick();
    isExportingRef.current = true;
    setExportToast(null);
    setExportingPct(0);
    setShowSummary(false);

    try {
      const blob = await vp.exportClipWebM((pct) => {
        setExportingPct(pct);
      });
      await saveBlobToDisk(blob);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setExportToast({ text: `No se pudo exportar WebM: ${msg}`, error: true });
    } finally {
      isExportingRef.current = false;
      setExportingPct(null);
    }
  }, [saveBlobToDisk]);

  useEffect(() => {
    if (!exportToast) return;
    const id = window.setTimeout(() => setExportToast(null), 5500);
    return () => window.clearTimeout(id);
  }, [exportToast]);

  // Selected entity metadata + live interpolated telemetry
  const selectedEntry = selectedEntityId ? entityLookup.get(selectedEntityId) ?? null : null;
  const selectedTelemetry = useMemo(() => {
    if (!selectedEntry) return null;
    return getLiveEntityTelemetry(battleLog, selectedEntry.index, timeSec);
  }, [battleLog, selectedEntry, timeSec]);

  const targetEntry =
    selectedTelemetry?.targetId ? entityLookup.get(selectedTelemetry.targetId) ?? null : null;
  const targetTelemetry = useMemo(() => {
    if (!targetEntry) return null;
    return getLiveEntityTelemetry(battleLog, targetEntry.index, timeSec);
  }, [battleLog, targetEntry, timeSec]);

  // Target-lock SVG lines (selected ship + up to 24 firing non-drone ships)
  const targetLockLines = useMemo(() => {
    if (!scannerActive && !selectedEntityId) return [];
    const lines: Array<{
      id: string;
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      side: 'attacker' | 'defender';
      isSelected: boolean;
    }> = [];

    for (const m of markers) {
      if (!m.visible || !m.alive) continue;
      if (m.targetScreenX === undefined || m.targetScreenY === undefined) continue;
      const isSelected = m.entityId === selectedEntityId;
      if (!isSelected && (m.isDrone || lines.length >= 24)) continue;
      lines.push({
        id: `${m.entityId}->${m.targetEntityId ?? 't'}`,
        x1: m.screenX,
        y1: m.screenY,
        x2: m.targetScreenX,
        y2: m.targetScreenY,
        side: m.side,
        isSelected,
      });
    }
    return lines;
  }, [markers, scannerActive, selectedEntityId]);

  const visibleMarkers = useMemo(() => {
    if (scannerActive) {
      return markers.filter((m) => m.visible);
    }
    if (selectedEntityId) {
      return markers.filter((m) => m.visible && m.entityId === selectedEntityId);
    }
    return [];
  }, [markers, scannerActive, selectedEntityId]);

  const attackerBarPct =
    liveStrength.attackerInitialValue > 0
      ? Math.max(0, Math.min(100, (liveStrength.attackerValue / liveStrength.attackerInitialValue) * 100))
      : 0;
  const defenderBarPct =
    liveStrength.defenderInitialValue > 0
      ? Math.max(0, Math.min(100, (liveStrength.defenderValue / liveStrength.defenderInitialValue) * 100))
      : 0;

  const progressPct =
    battleLog.duration > 0 ? Math.max(0, Math.min(100, (timeSec / battleLog.duration) * 100)) : 0;

  const winnerBannerText =
    battleLog.winner === 'attacker'
      ? `Victoria de ${battleLog.setup.attacker.playerName}`
      : battleLog.winner === 'defender'
        ? `Victoria de ${battleLog.setup.defender.playerName}`
        : 'Empate Mutuo en Órbita';

  const revealedEnemyBlueprints = battleLog.setup.defender.blueprints;

  return (
    <div className="cinema-root" data-testid="battle-cinema-view">
      {/* Full-viewport Three.js Canvas */}
      <div
        ref={canvasHostRef}
        className={`cinema-canvas-host ${cameraMode === 'free' ? 'is-free-cam' : ''}`}
        onPointerDown={handleCanvasPointerDown}
        onPointerUp={handleCanvasPointerUp}
      />

      {/* Synchronized Pre-Rendered Ultra Video Layer (Galactic Reign interactive cinema!) */}
      {ultraVideoMode && preRenderedClip && (
        <div className="cinema-ultra-video-layer">
          <video
            ref={ultraVideoRef}
            src={preRenderedClip.objectUrl}
            className="cinema-ultra-video"
            muted
            playsInline
            onEnded={() => {
              setPlaying(false);
              setShowSummary(true);
            }}
          />
          <div className="cinema-ultra-badge">
            <Sparkles size={12} />
            <span>
              CINE PRE-RENDERIZADO ULTRA · {preRenderedClip.width}×{preRenderedClip.height} ·{' '}
              {preRenderedClip.fps} FPS
            </span>
            <button
              type="button"
              className="cinema-ultra-exit-btn"
              onClick={() => {
                soundEngine.playUiClick();
                setUltraVideoMode(false);
                viewportRef.current?.seek(timeSec);
              }}
            >
              Volver a 3D en vivo
            </button>
          </div>
        </div>
      )}

      {/* Optional Cinematic Letterbox Bars */}
      <div
        className={`cinema-letterbox cinema-letterbox-top ${settings.showLetterbox ? '' : 'is-hidden'}`}
      />
      <div
        className={`cinema-letterbox cinema-letterbox-bottom ${settings.showLetterbox ? '' : 'is-hidden'}`}
      />

      {/* 60 FPS Interactive Battle Scan Overlay */}
      {(scannerActive || selectedEntityId !== null) && (
        <div className="cinema-scan-overlay" data-testid="battle-scan-overlay">
          {scannerActive && (
            <div className="cinema-scan-banner">
              <span className="cinema-scan-dot" />
              <span>ESCÁNER TÁCTICO ACTIVO — HAZ CLIC EN CUALQUIER NAVE PARA INSPECCIONAR</span>
            </div>
          )}

          <svg className="cinema-scan-svg">
            {targetLockLines.map((line) => (
              <line
                key={line.id}
                x1={line.x1}
                y1={line.y1}
                x2={line.x2}
                y2={line.y2}
                className={`cinema-target-line ${line.side} ${line.isSelected ? 'is-selected' : ''}`}
              />
            ))}
          </svg>

          {visibleMarkers.map((m) => {
            const isSelected = m.entityId === selectedEntityId;
            const size = Math.round(m.boxSize);
            const showLabel = !m.isDrone || isSelected;
            const hpClass = m.hpPct > 0.55 ? 'hp-high' : m.hpPct > 0.25 ? 'hp-mid' : 'hp-low';

            return (
              <button
                key={m.entityId}
                type="button"
                data-testid="scan-marker"
                data-entity-id={m.entityId}
                className={`cinema-marker side-${m.side} ${isSelected ? 'is-selected' : ''} ${
                  !m.alive ? 'is-dead' : ''
                } ${m.isDrone ? 'is-drone' : ''}`}
                style={{
                  width: `${size}px`,
                  height: `${size}px`,
                  transform: `translate3d(${m.screenX.toFixed(1)}px, ${m.screenY.toFixed(1)}px, 0) translate(-50%, -50%)`,
                }}
                onClick={(ev) => {
                  ev.stopPropagation();
                  selectEntity(m.entityId, true);
                }}
                aria-label={`Inspeccionar ${m.blueprintName}`}
              >
                <div className="cinema-marker-box">
                  <span className="cinema-marker-corner tl" />
                  <span className="cinema-marker-corner tr" />
                  <span className="cinema-marker-corner bl" />
                  <span className="cinema-marker-corner br" />
                </div>

                {showLabel && (
                  <div className="cinema-marker-label">
                    <span>{m.blueprintName}</span>
                    {m.cloaked && <span className="cinema-marker-tag cloaked">[CLOAKED]</span>}
                    {m.hacked && <span className="cinema-marker-tag hacked">[EMP HACKED]</span>}
                    {m.alive && m.subsystems && m.subsystems[0] <= 50 && (
                      <span className={`cinema-marker-tag ${m.subsystems[0] === 0 ? 'dead' : 'sub-warn'}`}>
                        [ENG {m.subsystems[0] === 0 ? '✕' : '↓'}]
                      </span>
                    )}
                    {m.alive && m.subsystems && m.subsystems[1] <= 50 && (
                      <span className={`cinema-marker-tag ${m.subsystems[1] === 0 ? 'dead' : 'sub-warn'}`}>
                        [WEP {m.subsystems[1] === 0 ? '✕' : '↓'}]
                      </span>
                    )}
                    {m.alive && m.subsystems && m.subsystems[2] === 0 && (
                      <span className="cinema-marker-tag dead">[SHD ✕]</span>
                    )}
                    {m.alive && m.subsystems && m.subsystems[3] === 0 && (
                      <span className="cinema-marker-tag dead">[MOD ✕]</span>
                    )}
                    {!m.alive && <span className="cinema-marker-tag dead">[DESTRUIDA]</span>}
                  </div>
                )}

                {!showLabel && (m.cloaked || m.hacked) && (
                  <div className="cinema-marker-label">
                    {m.cloaked && <span className="cinema-marker-tag cloaked">[CLOAKED]</span>}
                    {m.hacked && <span className="cinema-marker-tag hacked">[EMP HACKED]</span>}
                  </div>
                )}

                {m.alive && (
                  <div className="cinema-marker-bars">
                    <div className="cinema-mini-bar">
                      <div
                        className={`cinema-mini-bar-fill ${hpClass}`}
                        style={{ width: `${Math.round(m.hpPct * 100)}%` }}
                      />
                    </div>
                    {m.shieldPct > 0.01 && (
                      <div className="cinema-mini-bar">
                        <div
                          className="cinema-mini-bar-fill shield"
                          style={{ width: `${Math.round(m.shieldPct * 100)}%` }}
                        />
                      </div>
                    )}
                  </div>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* Top CIC Telemetry Bar */}
      <header className="cinema-top-hud">
        {/* Left: Attacker vs Defender Live Fleet Strength */}
        <div className="cinema-fleet-panel">
          <div className="cinema-fleet-row">
            <div className="cinema-fleet-side">
              <span className="cinema-side-dot attacker" />
              <span className="cinema-fleet-name">{battleLog.setup.attacker.playerName}</span>
            </div>
            <div className="cinema-fleet-metrics">
              <span>
                <strong>{liveStrength.attackerShips}</strong>/{liveStrength.attackerInitialShips} naves
              </span>
              {liveStrength.attackerDrones > 0 && <span>+{liveStrength.attackerDrones} dr</span>}
              <span>
                <strong>{liveStrength.attackerValue}</strong> cr
              </span>
            </div>
          </div>

          <div className="cinema-strength-bars">
            <div className="cinema-bar-track" title="Fuerza viva del Atacante">
              <div
                className="cinema-bar-fill attacker"
                style={{ width: `${attackerBarPct.toFixed(1)}%` }}
              />
            </div>
            <div className="cinema-bar-track is-rtl" title="Fuerza viva del Defensor">
              <div
                className="cinema-bar-fill defender"
                style={{ width: `${defenderBarPct.toFixed(1)}%` }}
              />
            </div>
          </div>

          <div className="cinema-fleet-row">
            <div className="cinema-fleet-side">
              <span className="cinema-side-dot defender" />
              <span className="cinema-fleet-name">{battleLog.setup.defender.playerName}</span>
            </div>
            <div className="cinema-fleet-metrics">
              <span>
                <strong>{liveStrength.defenderShips}</strong>/{liveStrength.defenderInitialShips} naves
              </span>
              {liveStrength.defenderDrones > 0 && <span>+{liveStrength.defenderDrones} dr</span>}
              <span>
                <strong>{liveStrength.defenderValue}</strong> cr
              </span>
            </div>
          </div>
        </div>

        {/* Center: Act & Director Caption */}
        <div className="cinema-director-pill">
          <div className="cinema-director-meta">
            <span className="cinema-act-badge">
              {currentShot ? formatActRoman(currentShot.act) : 'ACTO I'}
            </span>
            <span>·</span>
            <span>{title ?? battleLog.setup.planetName}</span>
            {currentShot && currentShot.slowMoFactor < 1 && (
              <span className="cinema-slowmo-badge">SLOW-MO</span>
            )}
          </div>
          <div className="cinema-caption">
            {currentShot?.caption ?? `Combate en órbita sobre ${battleLog.setup.planetName}`}
          </div>
          {subtitle && <div className="cinema-subtitle">{subtitle}</div>}
        </div>

        {/* Right: Battle Scan Toggle, Settings, Back */}
        <div className="cinema-top-actions">
          <button
            type="button"
            data-testid="scanner-toggle"
            className={`cinema-btn cinema-btn-scanner ${scannerActive ? 'is-active' : ''}`}
            onClick={toggleScanner}
            title="Activar o desactivar Escáner Táctico de Batalla (Tecla S)"
          >
            <Radar size={15} />
            <span>{scannerActive ? 'ESCÁNER ACTIVO (S)' : 'ACTIVAR ESCÁNER (S)'}</span>
          </button>

          <button
            type="button"
            className="cinema-btn cinema-btn-icon"
            onClick={() => {
              soundEngine.playUiClick();
              onOpenSettings();
            }}
            title="Configuración de Audio y Gráficos"
            aria-label="Configuración"
          >
            <Settings size={15} />
          </button>

          <button
            type="button"
            className="cinema-btn"
            onClick={() => {
              soundEngine.playUiClick();
              onClose();
            }}
          >
            <ArrowLeft size={15} />
            <span>Salir</span>
          </button>
        </div>
      </header>

      {/* Right-Side Tactical Scanner Inspector Drawer */}
      {selectedEntry && selectedTelemetry && (
        <aside className="cinema-inspector" data-testid="scanner-inspector">
          {(() => {
            const meta = selectedEntry.meta;
            const hull = HULLS[meta.hullId];
            const weapon = WEAPONS[meta.weaponId];
            const special = SPECIALS[meta.specialId];
            const faction = FACTIONS[meta.factionId];

            const isDead =
              !selectedTelemetry.alive &&
              meta.deathTime !== null &&
              timeSec >= meta.deathTime;
            const statusLabel = isDead
              ? 'DESTRUIDA'
              : selectedTelemetry.hacked
                ? 'HACKEADA'
                : selectedTelemetry.cloaked
                  ? 'CAMUFLADA'
                  : 'OPERATIVA';
            const statusClass = isDead
              ? 'status-dead'
              : selectedTelemetry.hacked
                ? 'status-hacked'
                : selectedTelemetry.cloaked
                  ? 'status-cloaked'
                  : 'status-ok';

            const hpPct = meta.maxHp > 0 ? Math.max(0, Math.min(100, (selectedTelemetry.hp / meta.maxHp) * 100)) : 0;
            const shPct =
              meta.maxShield > 0
                ? Math.max(0, Math.min(100, (selectedTelemetry.shield / meta.maxShield) * 100))
                : 0;
            const isFollowing = followEntityId === meta.id;

            return (
              <>
                <div className="cinema-inspector-header">
                  <div className="cinema-inspector-title-wrap">
                    <div className="cinema-inspector-eyebrow">
                      <span className={`side-${meta.side}`}>
                        {meta.side === 'attacker' ? 'ATACANTE' : 'DEFENSOR'}
                      </span>
                      <span>·</span>
                      <span>{faction.shortName}</span>
                      {meta.isDrone && <span>· DRON ×{meta.squadronSize}</span>}
                    </div>
                    <h3 className="cinema-inspector-name">{meta.blueprintName}</h3>
                    <div className="cinema-inspector-sub">
                      {hull.name} ({hull.roleTitle})
                    </div>
                  </div>

                  <button
                    type="button"
                    className="cinema-btn cinema-btn-icon"
                    onClick={() => selectEntity(null, false)}
                    aria-label="Cerrar Inspector"
                  >
                    <X size={15} />
                  </button>
                </div>

                <div className="cinema-inspector-body">
                  {/* Status & Follow Camera Toggle */}
                  <div className="cinema-status-row">
                    <span className={`cinema-status-pill ${statusClass}`}>{statusLabel}</span>
                    <button
                      type="button"
                      className={`cinema-btn ${isFollowing ? 'cinema-btn-active' : ''}`}
                      onClick={() => handleToggleFollow(meta.id)}
                    >
                      <Eye size={14} />
                      <span>{isFollowing ? 'Siguiendo' : 'Seguir Nave'}</span>
                    </button>
                  </div>

                  {/* Live Vitals */}
                  <div className="cinema-vitals-block">
                    <div className="cinema-vital-row">
                      <div className="cinema-vital-head">
                        <span>CASCO (HP)</span>
                        <strong>
                          {Math.round(selectedTelemetry.hp)} / {Math.round(meta.maxHp)}
                        </strong>
                      </div>
                      <div className="cinema-vital-track">
                        <div
                          className={`cinema-vital-fill hp ${hpPct < 30 ? 'low' : ''}`}
                          style={{ width: `${hpPct.toFixed(1)}%` }}
                        />
                      </div>
                    </div>

                    <div className="cinema-vital-row">
                      <div className="cinema-vital-head">
                        <span>ESCUDOS</span>
                        <strong>
                          {Math.round(selectedTelemetry.shield)} / {Math.round(meta.maxShield)}
                        </strong>
                      </div>
                      <div className="cinema-vital-track">
                        <div
                          className="cinema-vital-fill shield"
                          style={{ width: `${shPct.toFixed(1)}%` }}
                        />
                      </div>
                    </div>
                  </div>

                  {/* Subsystem Integrity Grid (Non-Lethal Module Damage Forensics) */}
                  {!meta.isDrone && (
                    <div className="cinema-subsystems-block">
                      <div className="cinema-module-label" style={{ marginBottom: 4 }}>
                        INTEGRIDAD DE MÓDULOS
                      </div>
                      <div className="cinema-subsystems-grid">
                        {[
                          {
                            label: 'Motores',
                            pct: selectedTelemetry.subsystems[0],
                            penalty:
                              selectedTelemetry.subsystems[0] === 0
                                ? '-65% Vel / Evasión'
                                : selectedTelemetry.subsystems[0] <= 50
                                  ? 'Empuje reducido'
                                  : 'Óptimo',
                          },
                          {
                            label: 'Armamento',
                            pct: selectedTelemetry.subsystems[1],
                            penalty:
                              selectedTelemetry.subsystems[1] === 0
                                ? 'Reserva (-55% cad.)'
                                : selectedTelemetry.subsystems[1] <= 50
                                  ? 'Cadencia reducida'
                                  : 'Óptimo',
                          },
                          {
                            label: 'Gen. Escudos',
                            pct: selectedTelemetry.subsystems[2],
                            penalty:
                              selectedTelemetry.subsystems[2] === 0
                                ? 'Sin regeneración'
                                : selectedTelemetry.subsystems[2] <= 50
                                  ? 'Regen. lenta'
                                  : 'Óptimo',
                          },
                          {
                            label: 'Mód. Especial',
                            pct: selectedTelemetry.subsystems[3],
                            penalty:
                              meta.specialId === 'none'
                                ? 'Sin módulo'
                                : selectedTelemetry.subsystems[3] === 0
                                  ? 'Desactivado'
                                  : selectedTelemetry.subsystems[3] <= 50
                                    ? 'Degradado'
                                    : 'Óptimo',
                          },
                        ].map((sub) => {
                          const stateCls =
                            sub.pct === 0
                              ? 'is-destroyed'
                              : sub.pct <= 50
                                ? 'is-damaged'
                                : 'is-intact';
                          return (
                            <div key={sub.label} className={`cinema-sub-cell ${stateCls}`}>
                              <div className="cinema-sub-head">
                                <span>{sub.label}</span>
                                <strong>{sub.pct}%</strong>
                              </div>
                              <div className="cinema-vital-track" style={{ height: 4 }}>
                                <div
                                  className={`cinema-sub-fill ${stateCls}`}
                                  style={{ width: `${sub.pct}%` }}
                                />
                              </div>
                              <span className="cinema-sub-status">{sub.penalty}</span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Combat Telemetry Metrics */}
                  <div className="cinema-stats-grid">
                    <div className="cinema-stat-cell">
                      <span className="cinema-stat-label">Daño Total</span>
                      <span className="cinema-stat-value">{Math.round(meta.totalDamageDealt)}</span>
                    </div>
                    <div className="cinema-stat-cell">
                      <span className="cinema-stat-label">Bajas</span>
                      <span className="cinema-stat-value">{meta.kills}</span>
                    </div>
                    <div className="cinema-stat-cell">
                      <span className="cinema-stat-label">Valor</span>
                      <span className="cinema-stat-value">{meta.cost} cr</span>
                    </div>
                  </div>

                  {/* Destruction Forensics (if destroyed) */}
                  {isDead && meta.deathTime !== null && (
                    <div className="cinema-death-box">
                      <div className="cinema-death-title">
                        <Skull size={12} style={{ verticalAlign: '-2px', marginRight: 5 }} />
                        DESTRUIDA A LOS {formatPreciseTime(meta.deathTime)}
                      </div>
                      <div className="cinema-death-reason">
                        {meta.deathReason ?? 'Pérdida catastrófica de casco'}
                      </div>
                      <div className="cinema-death-meta">
                        <span>Atacante: {meta.killedByName ?? 'Fuego enemigo'}</span>
                        {meta.killedById && entityLookup.has(meta.killedById) && (
                          <button
                            type="button"
                            className="cinema-btn"
                            style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                            onClick={() => selectEntity(meta.killedById, true)}
                          >
                            Ver atacante
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Current Target Lock */}
                  {targetEntry && targetTelemetry && (
                    <div className="cinema-target-box">
                      <div style={{ minWidth: 0 }}>
                        <div className="cinema-module-label">
                          <Target size={11} style={{ verticalAlign: '-1px', marginRight: 4 }} />
                          OBJETIVO ACTUAL
                        </div>
                        <div className="cinema-module-name" style={{ fontSize: 12 }}>
                          {targetEntry.meta.blueprintName}
                        </div>
                        <div className="cinema-module-desc">
                          {HULLS[targetEntry.meta.hullId].name} · HP{' '}
                          {Math.round(
                            (targetTelemetry.hp / Math.max(1, targetEntry.meta.maxHp)) * 100,
                          )}
                          %
                        </div>
                      </div>
                      <button
                        type="button"
                        className="cinema-btn"
                        style={{ height: 28, padding: '0 9px', fontSize: 11, flexShrink: 0 }}
                        onClick={() => {
                          selectEntity(targetEntry.meta.id, true);
                          setFollowEntityId(targetEntry.meta.id);
                          viewportRef.current?.focusEntity(targetEntry.meta.id);
                        }}
                      >
                        <Crosshair size={12} />
                        <span>Enfocar</span>
                      </button>
                    </div>
                  )}

                  {/* Weapon Module */}
                  <div className="cinema-module-card">
                    <span className="cinema-module-label">Armamento Principal</span>
                    <span className="cinema-module-name">{weapon.name}</span>
                    <span className="cinema-module-desc">{weapon.guidance}</span>
                    <div className="cinema-counter-tags">
                      {weapon.strongAgainst.map((tag) => (
                        <span key={`w-s-${tag}`} className="cinema-tag">
                          +{tag}
                        </span>
                      ))}
                      {weapon.weakAgainst.map((tag) => (
                        <span key={`w-w-${tag}`} className="cinema-tag weak">
                          -{tag}
                        </span>
                      ))}
                    </div>
                  </div>

                  {/* Special Module */}
                  <div className="cinema-module-card">
                    <span className="cinema-module-label">
                      <Shield size={11} style={{ verticalAlign: '-1px', marginRight: 4 }} />
                      Módulo Especial
                    </span>
                    <span className="cinema-module-name">{special.name}</span>
                    <span className="cinema-module-desc">{special.guidance}</span>
                    {special.id !== 'none' && (
                      <div className="cinema-counter-tags">
                        {special.strongAgainst.map((tag) => (
                          <span key={`s-s-${tag}`} className="cinema-tag">
                            +{tag}
                          </span>
                        ))}
                        {special.weakAgainst.map((tag) => (
                          <span key={`s-w-${tag}`} className="cinema-tag weak">
                            -{tag}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </>
            );
          })()}
        </aside>
      )}

      {/* Export Status Toast */}
      {exportToast && (
        <div className={`cinema-export-toast ${exportToast.error ? 'is-error' : ''}`}>
          {exportToast.text}
        </div>
      )}

      {/* Bottom Transport & Narrative Timeline Scrubber */}
      <footer className="cinema-bottom-hud">
        {/* Narrative Timeline Scrubber */}
        <div className="cinema-timeline-row">
          <div className="cinema-time-readout">
            <strong>{formatTime(timeSec)}</strong> / {formatTime(battleLog.duration)}
          </div>

          <div
            ref={scrubberRef}
            className="cinema-scrubber-wrap"
            onPointerDown={handleScrubberPointerDown}
            role="slider"
            aria-label="Línea de tiempo de batalla"
            aria-valuemin={0}
            aria-valuemax={Math.round(battleLog.duration)}
            aria-valuenow={Math.round(timeSec)}
          >
            <div className="cinema-scrubber-track">
              <div className="cinema-scrubber-fill" style={{ width: `${progressPct}%` }} />
              <div className="cinema-scrubber-thumb" style={{ left: `${progressPct}%` }} />

              {/* Narrative Beat Markers */}
              {cameraScript.beats.map((beat, idx) => {
                const pct =
                  battleLog.duration > 0
                    ? Math.max(0, Math.min(100, (beat.time / battleLog.duration) * 100))
                    : 0;
                const localized = localizeBeatLabel(beat);
                return (
                  <button
                    key={`${beat.eventType}-${beat.time}-${idx}`}
                    type="button"
                    className={`cinema-beat-pin severity-${beat.severity}`}
                    style={{ left: `${pct}%` }}
                    onPointerDown={(ev) => ev.stopPropagation()}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      soundEngine.playUiClick();
                      handleSeek(beat.time);
                    }}
                    onMouseEnter={() => setHoveredBeat(beat)}
                    onMouseLeave={() => setHoveredBeat((curr) => (curr === beat ? null : curr))}
                    aria-label={`${formatTime(beat.time)} ${localized}`}
                    title={`${formatTime(beat.time)} — ${localized}`}
                  />
                );
              })}

              {hoveredBeat && (
                <div
                  className="cinema-beat-tooltip"
                  style={{
                    left: `${
                      battleLog.duration > 0
                        ? Math.max(8, Math.min(92, (hoveredBeat.time / battleLog.duration) * 100))
                        : 50
                    }%`,
                  }}
                >
                  <span className="cinema-beat-tooltip-time">{formatTime(hoveredBeat.time)}</span>
                  <span>{localizeBeatLabel(hoveredBeat)}</span>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Transport Controls Row */}
        <div className="cinema-controls-row">
          <div className="cinema-controls-group">
            <button
              type="button"
              className="cinema-btn cinema-btn-primary"
              onClick={togglePlayPause}
              title="Reproducir / Pausar (Espacio)"
            >
              {playing ? <Pause size={15} /> : <Play size={15} />}
              <span>{playing ? 'Pausar' : 'Reproducir'}</span>
            </button>

            <button
              type="button"
              className="cinema-btn"
              onClick={handleRewind10}
              title="Retroceder 10 segundos"
            >
              <RotateCcw size={14} />
              <span>-10s</span>
            </button>

            <div className="cinema-speed-group" role="group" aria-label="Velocidad de reproducción">
              {PLAYBACK_SPEEDS.map((mult) => (
                <button
                  key={mult}
                  type="button"
                  className={`cinema-speed-btn ${Math.abs(speed - mult) < 0.01 ? 'is-active' : ''}`}
                  onClick={() => handleSpeedChange(mult)}
                >
                  {mult}x
                </button>
              ))}
            </div>
          </div>

          <div className="cinema-controls-group">
            <button
              type="button"
              className={`cinema-btn ${cameraMode === 'free' ? 'cinema-btn-active' : ''}`}
              onClick={handleToggleCameraMode}
            >
              {cameraMode === 'cinematic' ? <Film size={14} /> : <Camera size={14} />}
              <span>
                {cameraMode === 'cinematic' ? 'Director Cinematográfico' : 'Cámara Libre'}
              </span>
            </button>

            {cameraMode === 'free' && (
              <span className="cinema-cam-hint">Arrastrar: Orbitar · Der/Shift: Mover · Rueda: Zoom</span>
            )}

            <button
              type="button"
              className="cinema-quality-pill"
              onClick={() => {
                soundEngine.playUiClick();
                onOpenSettings();
              }}
              title="Cambiar calidad gráfica"
            >
              <Sparkles size={13} />
              <span>CALIDAD: {formatQualityLabel(settings.graphicsQuality)}</span>
            </button>

            <button
              type="button"
              className={`cinema-btn cinema-btn-ultra ${preRenderedClip ? 'is-ready' : ''}`}
              onClick={() => {
                soundEngine.playUiClick();
                setShowPreRenderModal(true);
              }}
              disabled={exportingPct !== null}
              title="Pre-renderizar combate cuadro por cuadro en calidad Ultra sin saltos de FPS"
            >
              <Sparkles size={14} />
              <span>
                {preRenderProgress
                  ? `Pre-Render ${preRenderProgress.pct}%`
                  : preRenderedClip
                    ? 'Cine Ultra Listo'
                    : 'Pre-Render Ultra'}
              </span>
            </button>

            <button
              type="button"
              className="cinema-btn"
              onClick={handleExportWebM}
              disabled={exportingPct !== null || preRenderProgress !== null}
              title="Grabar y exportar repetición rápida en formato WebM"
            >
              {exportingPct !== null ? <Video size={14} /> : <Download size={14} />}
              <span>
                {exportingPct !== null
                  ? `Exportando ${exportingPct}%...`
                  : 'Exportar Rápido (.webm)'}
              </span>
            </button>
          </div>
        </div>
      </footer>

      {/* Offline Ultra Pre-Render Studio Modal */}
      {showPreRenderModal && (
        <div className="cinema-summary-backdrop" data-testid="prerender-modal">
          <div className="cinema-prerender-card">
            <div className="cinema-prerender-head">
              <div>
                <div className="cinema-summary-eyebrow">
                  ESTUDIO DE PRE-RENDERIZADO LOCAL · WEBCODECS VP9
                </div>
                <h2 className="cinema-summary-title" style={{ fontSize: 20 }}>
                  Pre-Render Cinematográfico Ultra
                </h2>
              </div>
              {!preRenderProgress && (
                <button
                  type="button"
                  className="cinema-icon-btn"
                  onClick={() => setShowPreRenderModal(false)}
                  aria-label="Cerrar estudio de pre-render"
                >
                  <X size={16} />
                </button>
              )}
            </div>

            <p className="cinema-prerender-desc">
              Renderiza cada fotograma de forma determinista (<strong>8× MSAA HDR</strong>, sombras
              dinámicas 2K, rayos volumétricos y máxima densidad de partículas) sin importar los FPS
              en tiempo real. Al terminar puedes verlo aquí mismo con <strong>Battle Scan interactivo</strong>{' '}
              o guardarlo en disco como <code>.webm</code>.
            </p>

            {!preRenderProgress ? (
              <>
                <div className="cinema-preset-list">
                  {PRE_RENDER_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className={`cinema-preset-card ${
                        selectedPresetId === preset.id ? 'is-selected' : ''
                      }`}
                      onClick={() => {
                        soundEngine.playUiClick();
                        setSelectedPresetId(preset.id);
                      }}
                    >
                      <div className="cinema-preset-top">
                        <strong>{preset.label}</strong>
                        <span className="cinema-preset-badge">{preset.badge}</span>
                      </div>
                      <span className="cinema-preset-meta">{preset.desc}</span>
                    </button>
                  ))}
                </div>

                {preRenderedClip && (
                  <div className="cinema-prerender-ready-box">
                    <div>
                      <strong>Master listo:</strong> {preRenderedClip.width}×{preRenderedClip.height} @{' '}
                      {preRenderedClip.fps} FPS · {(preRenderedClip.blob.size / (1024 * 1024)).toFixed(1)} MB
                    </div>
                    <div className="cinema-prerender-ready-actions">
                      <button
                        type="button"
                        className="cinema-btn cinema-btn-primary"
                        onClick={handleEnterUltraVideoPlayer}
                      >
                        <Play size={14} />
                        <span>Ver Cine Pre-Renderizado</span>
                      </button>
                      <button
                        type="button"
                        className="cinema-btn"
                        onClick={() =>
                          void saveBlobToDisk(
                            preRenderedClip.blob,
                            `-ultra-${preRenderedClip.height}p`,
                          )
                        }
                      >
                        <Download size={14} />
                        <span>Guardar .webm</span>
                      </button>
                    </div>
                  </div>
                )}

                <div className="cinema-prerender-footer">
                  <button
                    type="button"
                    className="cinema-btn"
                    onClick={() => setShowPreRenderModal(false)}
                  >
                    Cerrar
                  </button>
                  <button
                    type="button"
                    className="cinema-btn cinema-btn-primary"
                    onClick={() => void handleStartPreRender()}
                  >
                    <Sparkles size={14} />
                    <span>
                      {preRenderedClip ? 'Volver a Pre-Renderizar' : 'Iniciar Pre-Render Ultra'}
                    </span>
                  </button>
                </div>
              </>
            ) : (
              <div className="cinema-prerender-progress-box">
                <div className="cinema-vital-head" style={{ fontSize: 13 }}>
                  <span>
                    Renderizando fotograma{' '}
                    <strong>
                      {preRenderProgress.frame} / {preRenderProgress.totalFrames}
                    </strong>
                  </span>
                  <strong>{preRenderProgress.pct}%</strong>
                </div>
                <div className="cinema-vital-track" style={{ height: 10 }}>
                  <div
                    className="cinema-vital-fill shield"
                    style={{ width: `${preRenderProgress.pct}%` }}
                  />
                </div>
                <div className="cinema-prerender-metrics">
                  <span>Tiempo batalla: {formatPreciseTime(preRenderProgress.simTimeSec)}</span>
                  <span>Transcurrido: {formatTime(preRenderProgress.elapsedSec)}</span>
                  <span>Restante aprox.: {formatTime(preRenderProgress.etaSec)}</span>
                </div>
                <div className="cinema-prerender-footer" style={{ marginTop: 10 }}>
                  <button
                    type="button"
                    className="cinema-btn"
                    onClick={handleCancelPreRender}
                  >
                    Cancelar Pre-Render
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Post-Battle Summary Card */}
      {showSummary && (
        <div className="cinema-summary-backdrop" data-testid="battle-summary">
          <div className="cinema-summary-card">
            <div className="cinema-summary-hero">
              <div>
                <div className="cinema-summary-eyebrow">
                  INFORME DE COMBATE · {battleLog.setup.planetName.toUpperCase()} ·{' '}
                  {formatTime(battleLog.duration)}
                </div>
                <h2 className="cinema-summary-title">{winnerBannerText}</h2>
              </div>

              {academyStarsEarned !== undefined && (
                <div className="cinema-summary-stars" aria-label={`${academyStarsEarned} de 3 estrellas`}>
                  {[1, 2, 3].map((n) => (
                    <Star
                      key={n}
                      size={20}
                      fill={n <= academyStarsEarned ? '#e8a838' : 'transparent'}
                      color={n <= academyStarsEarned ? '#e8a838' : '#5b6e84'}
                    />
                  ))}
                  <span style={{ fontSize: 12, fontWeight: 700, color: '#edf2f7', marginLeft: 4 }}>
                    {academyStarsEarned}/3
                  </span>
                </div>
              )}
            </div>

            <div className="cinema-summary-body">
              {/* Attacker vs Defender Losses & Survivors */}
              <div className="cinema-summary-sides">
                <div
                  className={`cinema-summary-side-box ${
                    battleLog.winner === 'attacker' ? 'winner' : ''
                  }`}
                >
                  <div className="cinema-summary-side-head">
                    <span className="cinema-fleet-side">
                      <span className="cinema-side-dot attacker" />
                      <strong>{battleLog.setup.attacker.playerName}</strong>
                    </span>
                    <span style={{ fontSize: 11, color: '#8fa3b8' }}>
                      {FACTIONS[battleLog.setup.attacker.factionId].shortName}
                    </span>
                  </div>
                  <div className="cinema-summary-kv">
                    <span>Naves sobrevivientes</span>
                    <strong>
                      {battleLog.summary.attacker.survivingShips} /{' '}
                      {battleLog.summary.attacker.initialShips}
                    </strong>
                  </div>
                  <div className="cinema-summary-kv">
                    <span>Valor retenido</span>
                    <strong>
                      {battleLog.summary.attacker.survivingCost} /{' '}
                      {battleLog.summary.attacker.initialCost} cr
                    </strong>
                  </div>
                  <div className="cinema-summary-kv">
                    <span>Daño infligido</span>
                    <strong>{Math.round(battleLog.summary.attacker.damageDealt)}</strong>
                  </div>
                  {battleLog.summary.attacker.dronesLaunched > 0 && (
                    <div className="cinema-summary-kv">
                      <span>Drones desplegados</span>
                      <strong>{battleLog.summary.attacker.dronesLaunched}</strong>
                    </div>
                  )}
                </div>

                <div
                  className={`cinema-summary-side-box ${
                    battleLog.winner === 'defender' ? 'winner' : ''
                  }`}
                >
                  <div className="cinema-summary-side-head">
                    <span className="cinema-fleet-side">
                      <span className="cinema-side-dot defender" />
                      <strong>{battleLog.setup.defender.playerName}</strong>
                    </span>
                    <span style={{ fontSize: 11, color: '#8fa3b8' }}>
                      {FACTIONS[battleLog.setup.defender.factionId].shortName}
                    </span>
                  </div>
                  <div className="cinema-summary-kv">
                    <span>Naves sobrevivientes</span>
                    <strong>
                      {battleLog.summary.defender.survivingShips} /{' '}
                      {battleLog.summary.defender.initialShips}
                    </strong>
                  </div>
                  <div className="cinema-summary-kv">
                    <span>Valor retenido</span>
                    <strong>
                      {battleLog.summary.defender.survivingCost} /{' '}
                      {battleLog.summary.defender.initialCost} cr
                    </strong>
                  </div>
                  <div className="cinema-summary-kv">
                    <span>Daño infligido</span>
                    <strong>{Math.round(battleLog.summary.defender.damageDealt)}</strong>
                  </div>
                  {battleLog.summary.defender.dronesLaunched > 0 && (
                    <div className="cinema-summary-kv">
                      <span>Drones desplegados</span>
                      <strong>{battleLog.summary.defender.dronesLaunched}</strong>
                    </div>
                  )}
                </div>
              </div>

              {/* MVP Ship Highlight */}
              {battleLog.summary.mvpName && (
                <div className="cinema-mvp-strip">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <Award size={20} color="#e8a838" />
                    <div>
                      <div className="cinema-module-label" style={{ color: '#e8a838' }}>
                        NAVE MVP DE LA BATALLA
                      </div>
                      <div style={{ fontSize: 14, fontWeight: 700 }}>
                        {battleLog.summary.mvpName} — {Math.round(battleLog.summary.mvpDamage)} daño ·{' '}
                        {battleLog.summary.mvpKills} bajas
                      </div>
                    </div>
                  </div>
                  {battleLog.summary.mvpEntityId && (
                    <button
                      type="button"
                      className="cinema-btn"
                      onClick={() => {
                        setShowSummary(false);
                        selectEntity(battleLog.summary.mvpEntityId, true);
                      }}
                    >
                      <Radar size={14} />
                      <span>Inspeccionar MVP</span>
                    </button>
                  )}
                </div>
              )}

              {/* Revealed Enemy Blueprints */}
              <div>
                <div className="cinema-module-label" style={{ marginBottom: 8 }}>
                  INTELIGENCIA: DISEÑOS ENEMIGOS REVELADOS ({revealedEnemyBlueprints.length})
                </div>
                <div className="cinema-intel-list">
                  {revealedEnemyBlueprints.map((bp) => (
                    <div key={bp.id} className="cinema-intel-card">
                      <strong>{bp.name}</strong>
                      <span style={{ color: '#8fa3b8' }}>
                        {HULLS[bp.hullId].name} · {WEAPONS[bp.weaponId].name}
                      </span>
                      <span style={{ color: '#5b6e84' }}>
                        {SPECIALS[bp.specialId].name} · {bp.totalCost} cr
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div className="cinema-summary-footer">
              <button
                type="button"
                className="cinema-btn"
                onClick={() => {
                  soundEngine.playUiClick();
                  setShowSummary(false);
                  handleSeek(0);
                  viewportRef.current?.play();
                }}
              >
                <RotateCcw size={14} />
                <span>Volver a Ver / Escanear</span>
              </button>

              <button
                type="button"
                className="cinema-btn cinema-btn-primary"
                onClick={() => {
                  soundEngine.playUiClick();
                  onClose();
                }}
              >
                <span>Continuar</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
