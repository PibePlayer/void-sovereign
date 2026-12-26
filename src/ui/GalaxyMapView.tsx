import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Crosshair,
  Eye,
  Film,
  Flag,
  FlaskConical,
  Hammer,
  Home,
  Layers,
  LogOut,
  Map as MapIcon,
  Navigation,
  RotateCcw,
  Send,
  Settings,
  Shield,
  Trophy,
  Wrench,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { FACTIONS, HULLS, TECH_TREE, WEAPONS } from '../core/data/catalog';
import {
  countFleetShips,
  getOpponentId,
  getPlayerIncome,
  getPlayerSectorsControlled,
  getVisiblePlanetIds,
} from '../core/strategy/gameEngine';
import type {
  BattleReportSummary,
  Fleet,
  FleetOrder,
  FleetOrderType,
  FleetUnitStack,
  GameState,
  Planet,
  PlayerId,
  ShipBlueprint,
  TechId,
  TurnSubmission,
} from '../core/types';
import { soundEngine } from '../audio/SoundEngine';
import { FleetBuildModal } from './FleetBuildModal';
import { ResearchModal } from './ResearchModal';
import { ShipDesignerModal } from './ShipDesignerModal';

export interface GalaxyMapViewProps {
  gameState: GameState;
  activePlayerId: PlayerId;
  onSubmitTurn: (submission: TurnSubmission) => void;
  onWatchBattle: (report: BattleReportSummary) => void;
  onOpenSettings: () => void;
  onExitToMenu: () => void;
}

/**
 * Remaps any purple hues from map definitions into CIC aerospace amber/slate tones
 * to strictly preserve the zero-purple-on-dark visual contract.
 */
function sanitizeCicColor(hex: string, isArtifact = false): string {
  const lower = hex.toLowerCase();
  if (
    lower === '#a855f7' ||
    lower === '#c084fc' ||
    lower === '#e879f9' ||
    lower === '#818cf8'
  ) {
    return isArtifact ? '#e8a838' : '#64748b';
  }
  return hex;
}

export const GalaxyMapView: React.FC<GalaxyMapViewProps> = ({
  gameState,
  activePlayerId,
  onSubmitTurn,
  onWatchBattle,
  onOpenSettings,
  onExitToMenu,
}) => {
  const player = gameState.players[activePlayerId];
  const opponentId = getOpponentId(activePlayerId);
  const opponent = gameState.players[opponentId];
  const playerFaction = FACTIONS[player.factionId];

  const [selectedFleetId, setSelectedFleetId] = useState<string>(player.fleets[0]?.id ?? '');
  const [selectedPlanetId, setSelectedPlanetId] = useState<string | null>(
    player.fleets[0]?.planetId ?? null,
  );
  const [moveMode, setMoveMode] = useState<boolean>(false);
  const [mobileTab, setMobileTab] = useState<'map' | 'fleets' | 'intel'>('map');
  const [mapZoom, setMapZoom] = useState<number>(1);
  const [mapPan, setMapPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const mapSvgRef = useRef<SVGSVGElement | null>(null);
  const mapPointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const mapGestureRef = useRef<{
    mode: 'none' | 'pan' | 'pinch';
    startX: number;
    startY: number;
    startPanX: number;
    startPanY: number;
    startDist: number;
    startZoom: number;
    moved: boolean;
  }>({
    mode: 'none',
    startX: 0,
    startY: 0,
    startPanX: 0,
    startPanY: 0,
    startDist: 0,
    startZoom: 1,
    moved: false,
  });

  // Per-turn draft state
  const [draftOrders, setDraftOrders] = useState<Record<string, FleetOrder>>(() => {
    const initial: Record<string, FleetOrder> = {};
    for (const f of player.fleets) {
      initial[f.id] = { fleetId: f.id, type: 'hold', builds: [] };
    }
    return initial;
  });
  const [draftResearchId, setDraftResearchId] = useState<TechId | null>(null);
  const [draftNewBlueprints, setDraftNewBlueprints] = useState<ShipBlueprint[]>([]);

  // Modals
  const [showDesigner, setShowDesigner] = useState(false);
  const [showResearch, setShowResearch] = useState(false);
  const [buildModalFleetId, setBuildModalFleetId] = useState<string | null>(null);

  // Reset drafts when turn or active player or match changes
  useEffect(() => {
    const initial: Record<string, FleetOrder> = {};
    for (const f of player.fleets) {
      initial[f.id] = { fleetId: f.id, type: 'hold', builds: [] };
    }
    setDraftOrders(initial);
    setDraftResearchId(null);
    setDraftNewBlueprints([]);
    setMoveMode(false);
    setSelectedFleetId(player.fleets[0]?.id ?? '');
    setSelectedPlanetId(player.fleets[0]?.planetId ?? null);
    setBuildModalFleetId(null);
  }, [gameState.matchId, gameState.turn, activePlayerId]);

  const allPlayerBlueprints = useMemo(
    () => [...player.blueprints, ...draftNewBlueprints],
    [player.blueprints, draftNewBlueprints],
  );

  const bpMap = useMemo(() => {
    const m = new Map<string, ShipBlueprint>();
    for (const bp of allPlayerBlueprints) m.set(bp.id, bp);
    return m;
  }, [allPlayerBlueprints]);

  const visiblePlanets = useMemo(
    () => getVisiblePlanetIds(gameState, activePlayerId),
    [gameState, activePlayerId],
  );

  // Income breakdown
  const controlledSectors = useMemo(
    () => getPlayerSectorsControlled(gameState, activePlayerId),
    [gameState, activePlayerId],
  );
  const colonyIncome = useMemo(
    () =>
      Object.values(gameState.planets)
        .filter((p) => p.ownerId === activePlayerId)
        .reduce((acc, p) => acc + p.resourceYield, 0),
    [gameState.planets, activePlayerId],
  );
  const sectorBonusIncome = useMemo(
    () => controlledSectors.reduce((acc, s) => acc + s.bonusYield, 0),
    [controlledSectors],
  );
  const totalIncome = getPlayerIncome(gameState, activePlayerId);

  // Compute total spent credits across research + colonize + builds
  const spendingBreakdown = useMemo(() => {
    let researchCost = 0;
    if (draftResearchId) {
      researchCost = TECH_TREE[draftResearchId]?.cost ?? 0;
    }

    let colonizeCost = 0;
    const colonizedSet = new Set<string>();
    let buildCost = 0;

    for (const fleet of player.fleets) {
      const order = draftOrders[fleet.id];
      if (!order) continue;
      if (order.type === 'colonize' && fleet.planetId) {
        const p = gameState.planets[fleet.planetId];
        if (p && p.ownerId === null && !colonizedSet.has(p.id)) {
          colonizedSet.add(p.id);
          colonizeCost += p.colonizeCost;
        }
      }
      for (const stack of order.builds ?? []) {
        const bp = bpMap.get(stack.blueprintId);
        if (bp && stack.count > 0) {
          buildCost += bp.totalCost * stack.count;
        }
      }
    }

    const total = researchCost + colonizeCost + buildCost;
    return {
      researchCost,
      colonizeCost,
      buildCost,
      total,
      remaining: Math.max(0, player.credits - total),
    };
  }, [draftResearchId, draftOrders, player.fleets, player.credits, gameState.planets, bpMap]);

  const selectedFleet: Fleet | undefined =
    player.fleets.find((f) => f.id === selectedFleetId) ?? player.fleets[0];
  const selectedOrder: FleetOrder | undefined = selectedFleet
    ? draftOrders[selectedFleet.id]
    : undefined;
  const selectedFleetPlanet: Planet | undefined =
    selectedFleet?.planetId ? gameState.planets[selectedFleet.planetId] : undefined;

  const isSelectedFleetDestroyed =
    !selectedFleet || selectedFleet.planetId === null || selectedFleet.respawnCooldown > 0;

  const selectedFleetQueuedShips = (selectedOrder?.builds ?? []).reduce(
    (acc, s) => acc + s.count,
    0,
  );
  const selectedFleetEffectiveShips = selectedFleet
    ? countFleetShips(selectedFleet) + selectedFleetQueuedShips
    : 0;

  // Check if another fleet already queued colonize on same planet
  const anotherFleetColonizingHere = useMemo(() => {
    if (!selectedFleet?.planetId) return false;
    return player.fleets.some(
      (f) =>
        f.id !== selectedFleet.id &&
        f.planetId === selectedFleet.planetId &&
        draftOrders[f.id]?.type === 'colonize',
    );
  }, [player.fleets, selectedFleet, draftOrders]);

  const canColonizeHere =
    !isSelectedFleetDestroyed &&
    selectedFleetPlanet !== undefined &&
    selectedFleetPlanet.ownerId === null &&
    selectedFleetEffectiveShips > 0 &&
    !anotherFleetColonizingHere &&
    (selectedOrder?.type === 'colonize' ||
      spendingBreakdown.remaining >= selectedFleetPlanet.colonizeCost);

  const canBombardHere =
    !isSelectedFleetDestroyed &&
    selectedFleetPlanet !== undefined &&
    selectedFleetPlanet.ownerId !== null &&
    selectedFleetPlanet.ownerId !== activePlayerId &&
    selectedFleetEffectiveShips > 0;

  const click = () => {
    soundEngine.unlock();
    soundEngine.playUiClick();
  };

  const updateFleetOrder = (fleetId: string, patch: Partial<FleetOrder>) => {
    setDraftOrders((prev) => {
      const existing: FleetOrder = prev[fleetId] ?? { fleetId, type: 'hold', builds: [] };
      return {
        ...prev,
        [fleetId]: {
          ...existing,
          ...patch,
          fleetId,
        },
      };
    });
  };

  const clampPan = (x: number, y: number, zoom: number) => {
    const maxOffsetX = Math.max(0, (1000 - 1000 / zoom) * 0.65);
    const maxOffsetY = Math.max(0, (600 - 600 / zoom) * 0.65);
    return {
      x: Math.max(-maxOffsetX, Math.min(maxOffsetX, x)),
      y: Math.max(-maxOffsetY, Math.min(maxOffsetY, y)),
    };
  };

  const adjustMapZoom = (delta: number) => {
    setMapZoom((prev) => {
      const next = Math.max(1, Math.min(2.6, Number((prev + delta).toFixed(2))));
      setMapPan((p) => clampPan(p.x, p.y, next));
      return next;
    });
  };

  const resetMapView = () => {
    setMapZoom(1);
    setMapPan({ x: 0, y: 0 });
  };

  const handleMapPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    mapPointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = mapGestureRef.current;
    if (mapPointersRef.current.size >= 2) {
      const pts = Array.from(mapPointersRef.current.values());
      g.mode = 'pinch';
      g.startDist = Math.max(12, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      g.startZoom = mapZoom;
      g.startX = (pts[0].x + pts[1].x) * 0.5;
      g.startY = (pts[0].y + pts[1].y) * 0.5;
      g.startPanX = mapPan.x;
      g.startPanY = mapPan.y;
      g.moved = true;
    } else if (e.pointerType === 'touch' || e.button === 0) {
      g.mode = 'pan';
      g.startX = e.clientX;
      g.startY = e.clientY;
      g.startPanX = mapPan.x;
      g.startPanY = mapPan.y;
      g.moved = false;
    }
  };

  const handleMapPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!mapPointersRef.current.has(e.pointerId)) return;
    mapPointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const svg = mapSvgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const g = mapGestureRef.current;
    if (g.mode === 'pinch' && mapPointersRef.current.size >= 2) {
      const pts = Array.from(mapPointersRef.current.values());
      const dist = Math.max(12, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      const nextZoom = Math.max(1, Math.min(2.6, g.startZoom * (dist / g.startDist)));
      const midX = (pts[0].x + pts[1].x) * 0.5;
      const midY = (pts[0].y + pts[1].y) * 0.5;
      const scaleX = 1000 / nextZoom / rect.width;
      const scaleY = 600 / nextZoom / rect.height;
      setMapZoom(nextZoom);
      setMapPan(
        clampPan(
          g.startPanX - (midX - g.startX) * scaleX,
          g.startPanY - (midY - g.startY) * scaleY,
          nextZoom,
        ),
      );
      g.moved = true;
    } else if (g.mode === 'pan' && mapZoom > 1.01) {
      const dx = e.clientX - g.startX;
      const dy = e.clientY - g.startY;
      if (Math.hypot(dx, dy) > 6) {
        g.moved = true;
      }
      if (g.moved) {
        const scaleX = 1000 / mapZoom / rect.width;
        const scaleY = 600 / mapZoom / rect.height;
        setMapPan(clampPan(g.startPanX - dx * scaleX, g.startPanY - dy * scaleY, mapZoom));
      }
    }
  };

  const handleMapPointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    mapPointersRef.current.delete(e.pointerId);
    if (mapPointersRef.current.size === 0) {
      mapGestureRef.current.mode = 'none';
      window.setTimeout(() => {
        mapGestureRef.current.moved = false;
      }, 0);
    }
  };

  const mapViewBox = useMemo(() => {
    const vbW = 1000 / mapZoom;
    const vbH = 600 / mapZoom;
    const vbX = (1000 - vbW) * 0.5 + mapPan.x;
    const vbY = (600 - vbH) * 0.5 + mapPan.y;
    return `${vbX.toFixed(1)} ${vbY.toFixed(1)} ${vbW.toFixed(1)} ${vbH.toFixed(1)}`;
  }, [mapZoom, mapPan]);

  const handlePlanetClick = (planet: Planet) => {
    if (mapGestureRef.current.moved) return;
    click();
    setSelectedPlanetId(planet.id);

    // If move mode is active and clicked planet is a neighbor of selectedFleet's planet, assign move!
    if (
      moveMode &&
      selectedFleet &&
      !isSelectedFleetDestroyed &&
      selectedFleetPlanet &&
      selectedFleetPlanet.neighbors.includes(planet.id) &&
      selectedFleetEffectiveShips > 0
    ) {
      updateFleetOrder(selectedFleet.id, { type: 'move', targetPlanetId: planet.id });
      setMoveMode(false);
      soundEngine.playShipSelect();
      return;
    }

    // Otherwise if one of player's fleets is on this planet, select it
    const friendlyHere = player.fleets.find(
      (f) => f.planetId === planet.id && f.respawnCooldown === 0,
    );
    if (friendlyHere) {
      setSelectedFleetId(friendlyHere.id);
      setMoveMode(false);
    }
  };

  const handleSubmit = () => {
    soundEngine.unlock();
    soundEngine.playTurnSubmit();
    const fleetOrders: FleetOrder[] = player.fleets.map((f) => {
      const o = draftOrders[f.id] ?? { fleetId: f.id, type: 'hold' as FleetOrderType };
      const cleanBuilds = (o.builds ?? []).filter((s) => s.count > 0);
      return {
        fleetId: f.id,
        type: o.type,
        ...(o.type === 'move' && o.targetPlanetId ? { targetPlanetId: o.targetPlanetId } : {}),
        ...(cleanBuilds.length > 0 ? { builds: cleanBuilds } : {}),
      };
    });

    const submission: TurnSubmission = {
      playerId: activePlayerId,
      turn: gameState.turn,
      researchTechId: draftResearchId,
      newBlueprints: draftNewBlueprints.length > 0 ? draftNewBlueprints : undefined,
      fleetOrders,
    };
    onSubmitTurn(submission);
  };

  // Deduplicated edges for SVG jump lanes
  const jumpLanes = useMemo(() => {
    const seen = new Set<string>();
    const lanes: [Planet, Planet][] = [];
    for (const p of Object.values(gameState.planets)) {
      for (const nid of p.neighbors) {
        const key = p.id < nid ? `${p.id}::${nid}` : `${nid}::${p.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const other = gameState.planets[nid];
        if (other) lanes.push([p, other]);
      }
    }
    return lanes;
  }, [gameState.planets]);

  // Sector shading centroids
  const sectorRegions = useMemo(() => {
    return gameState.sectors.map((sector) => {
      const pts = sector.planetIds
        .map((pid) => gameState.planets[pid])
        .filter((p): p is Planet => Boolean(p));
      const cx = pts.reduce((a, p) => a + p.x, 0) / Math.max(1, pts.length);
      const cy = pts.reduce((a, p) => a + p.y, 0) / Math.max(1, pts.length);
      const maxDist = pts.reduce((m, p) => Math.max(m, Math.hypot(p.x - cx, p.y - cy)), 40);
      const isArtifactSector = pts.some((p) => p.isArtifact);
      const ownerP1 = pts.length > 0 && pts.every((p) => p.ownerId === 'p1');
      const ownerP2 = pts.length > 0 && pts.every((p) => p.ownerId === 'p2');
      return {
        sector,
        cx,
        cy,
        rx: maxDist + 48,
        ry: Math.max(66, maxDist * 0.8 + 38),
        color: sanitizeCicColor(sector.color, isArtifactSector),
        ownerId: ownerP1 ? ('p1' as PlayerId) : ownerP2 ? ('p2' as PlayerId) : null,
      };
    });
  }, [gameState.sectors, gameState.planets]);

  // Fleets grouped by planet for badges
  const friendlyFleetsByPlanet = useMemo(() => {
    const m = new Map<string, Fleet[]>();
    for (const f of player.fleets) {
      if (f.planetId && f.respawnCooldown === 0) {
        const list = m.get(f.planetId) ?? [];
        list.push(f);
        m.set(f.planetId, list);
      }
    }
    return m;
  }, [player.fleets]);

  const enemyFleetsByPlanet = useMemo(() => {
    const m = new Map<string, Fleet[]>();
    for (const f of opponent.fleets) {
      if (f.planetId && f.respawnCooldown === 0 && visiblePlanets.has(f.planetId)) {
        const list = m.get(f.planetId) ?? [];
        list.push(f);
        m.set(f.planetId, list);
      }
    }
    return m;
  }, [opponent.fleets, visiblePlanets]);

  // Battles sorted newest first
  const sortedBattles = useMemo(
    () => [...gameState.battleReports].reverse(),
    [gameState.battleReports],
  );

  const inspectedPlanet = selectedPlanetId ? gameState.planets[selectedPlanetId] : selectedFleetPlanet;
  const buildModalFleet = buildModalFleetId
    ? player.fleets.find((f) => f.id === buildModalFleetId) ?? null
    : null;

  const intelEntries = Object.values(player.enemyIntel);

  return (
    <div className="cic-screen">
      {/* Top CIC Command Bar */}
      <header className="cic-hud-bar">
        <div className="cic-row" style={{ gap: 12 }}>
          <div className="cic-brand">
            <div className="cic-brand-mark" style={{ borderColor: playerFaction.primaryColor, color: playerFaction.primaryColor }}>
              <Shield size={16} />
            </div>
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 700, letterSpacing: '0.06em' }}>
                {player.name}{' '}
                <span style={{ color: 'var(--text-secondary)', fontWeight: 500 }}>
                  ({playerFaction.shortName})
                </span>
              </div>
              <div className="mono" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                TURNO {gameState.turn} · {gameState.mode === 'hotseat' ? 'HOTSEAT 2P' : 'VS IA'}
              </div>
            </div>
          </div>

          {/* VP Race */}
          <div className="vp-race" title="Carrera por Puntos de Victoria">
            <div className="vp-side">
              <span style={{ fontSize: 11, color: 'var(--cyan)', fontWeight: 700 }}>
                {gameState.players.p1.name}
              </span>
              <span className="vp-score mono" style={{ color: 'var(--cyan)' }}>
                {gameState.players.p1.victoryPoints}
              </span>
            </div>
            <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              VS · META {gameState.vpToWin} VP
            </span>
            <div className="vp-side">
              <span className="vp-score mono" style={{ color: 'var(--amber)' }}>
                {gameState.players.p2.victoryPoints}
              </span>
              <span style={{ fontSize: 11, color: 'var(--amber)', fontWeight: 700 }}>
                {gameState.players.p2.name}
              </span>
            </div>
          </div>
        </div>

        {/* Non-banking Credits Meter & Income */}
        <div className="cic-row" style={{ gap: 10 }}>
          <div
            className={`credits-meter ${spendingBreakdown.remaining > 0 ? 'warn' : ''}`}
            title="Los créditos no se acumulan entre turnos: gasta todo antes de enviar tu turno."
          >
            <div>
              <div className="telemetry-label">Créditos Este Turno (No Acumulables)</div>
              <div className="cic-row" style={{ gap: 8 }}>
                <span
                  className="mono"
                  style={{
                    fontSize: 16,
                    fontWeight: 800,
                    color: spendingBreakdown.remaining > 0 ? 'var(--amber)' : 'var(--emerald)',
                  }}
                >
                  {spendingBreakdown.remaining} / {player.credits} cr
                </span>
                {spendingBreakdown.remaining > 0 && (
                  <span className="badge badge-amber" style={{ fontSize: 10 }}>
                    <AlertTriangle size={11} />
                    Sin Gastar
                  </span>
                )}
              </div>
            </div>
            <div style={{ borderLeft: '1px solid var(--border-subtle)', paddingLeft: 10 }}>
              <div className="telemetry-label">Ingreso Próx. Turno</div>
              <div className="mono" style={{ fontSize: 12, color: 'var(--emerald)' }}>
                +{totalIncome} cr{' '}
                <span style={{ color: 'var(--text-muted)' }}>
                  ({colonyIncome} col + {sectorBonusIncome} sec)
                </span>
              </div>
            </div>
          </div>

          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={() => {
              click();
              onOpenSettings();
            }}
            title="Configuración"
            aria-label="Configuración"
          >
            <Settings size={16} />
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              click();
              onExitToMenu();
            }}
          >
            <LogOut size={14} />
            Menú
          </button>
        </div>
      </header>

      {/* Main 3-Column CIC Workspace (switches cleanly to active mobile tab on <=900px) */}
      <div className="galaxy-workspace" data-mobile-tab={mobileTab}>
        {/* LEFT DOCK: 4 Fleets & Orders */}
        <aside className="cic-dock cic-dock-left">
          <div className="panel-header">
            <h2 className="panel-title">Flotas de Combate (4)</h2>
            <span className="badge badge-cyan mono">
              {player.fleets.reduce((acc, f) => acc + countFleetShips(f), 0)} naves
            </span>
          </div>

          <div className="dock-scroll">
            {player.fleets.map((fleet) => {
              const order = draftOrders[fleet.id] ?? { fleetId: fleet.id, type: 'hold' };
              const destroyed = fleet.planetId === null || fleet.respawnCooldown > 0;
              const planet = fleet.planetId ? gameState.planets[fleet.planetId] : null;
              const queuedCount = (order.builds ?? []).reduce((a, s) => a + s.count, 0);
              const ships = countFleetShips(fleet);
              const isSelected = selectedFleet?.id === fleet.id;

              let orderLabel = 'Mantener';
              if (destroyed) orderLabel = `Reaparece en ${fleet.respawnCooldown}t`;
              else if (order.type === 'move' && order.targetPlanetId) {
                orderLabel = `Mover → ${gameState.planets[order.targetPlanetId]?.name ?? ''}`;
              } else if (order.type === 'colonize') orderLabel = 'Colonizar Planeta';
              else if (order.type === 'bombard') orderLabel = 'Bombardear Colonia';

              return (
                <button
                  key={fleet.id}
                  type="button"
                  className={`fleet-card ${isSelected ? 'selected' : ''} ${destroyed ? 'destroyed' : ''}`}
                  onClick={() => {
                    click();
                    setSelectedFleetId(fleet.id);
                    setMoveMode(false);
                    if (fleet.planetId) setSelectedPlanetId(fleet.planetId);
                  }}
                >
                  <div className="cic-row-between">
                    <div className="cic-row" style={{ gap: 7 }}>
                      <span className="badge badge-cyan mono">{fleet.index + 1}</span>
                      <strong style={{ fontSize: 13 }}>{fleet.name}</strong>
                    </div>
                    <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                      {ships}
                      {queuedCount > 0 ? <span style={{ color: 'var(--amber)' }}>+{queuedCount}</span> : ''} naves
                    </span>
                  </div>
                  <div className="cic-row-between" style={{ fontSize: 11.5 }}>
                    <span style={{ color: 'var(--text-secondary)' }}>
                      {planet ? planet.name : 'Destruida'}
                    </span>
                    <span
                      style={{
                        color:
                          order.type === 'move'
                            ? 'var(--cyan)'
                            : order.type === 'colonize'
                              ? 'var(--emerald)'
                              : order.type === 'bombard'
                                ? 'var(--crimson)'
                                : 'var(--text-muted)',
                        fontWeight: 600,
                      }}
                    >
                      {orderLabel}
                    </span>
                  </div>
                </button>
              );
            })}

            {/* Selected Fleet Command Console */}
            {selectedFleet && (
              <div className="panel" style={{ marginTop: 4 }}>
                <div className="panel-header">
                  <h3 className="panel-title">Órdenes · {selectedFleet.name}</h3>
                  <span className="mono" style={{ fontSize: 11, color: 'var(--amber)' }}>
                    {selectedFleet.totalValue} cr
                  </span>
                </div>
                <div className="panel-body cic-stack" style={{ gap: 10 }}>
                  {isSelectedFleetDestroyed ? (
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                      Esta flota fue destruida en combate y reaparecerá automáticamente en tu planeta natal en{' '}
                      <strong className="mono">{selectedFleet.respawnCooldown}</strong> turno(s).
                    </div>
                  ) : (
                    <>
                      <div className="order-actions-grid">
                        <button
                          type="button"
                          className={`btn btn-sm ${moveMode || selectedOrder?.type === 'move' ? 'btn-cyan' : ''}`}
                          disabled={selectedFleetEffectiveShips <= 0}
                          onClick={() => {
                            click();
                            setMoveMode((m) => {
                              const next = !m;
                              if (next && typeof window !== 'undefined' && window.innerWidth <= 900) {
                                setMobileTab('map');
                              }
                              return next;
                            });
                          }}
                        >
                          <Navigation size={13} />
                          {moveMode ? 'Elige Destino...' : 'Mover'}
                        </button>

                        <button
                          type="button"
                          className={`btn btn-sm ${selectedOrder?.type === 'colonize' ? 'btn-emerald' : ''}`}
                          disabled={!canColonizeHere}
                          onClick={() => {
                            click();
                            setMoveMode(false);
                            updateFleetOrder(selectedFleet.id, {
                              type: selectedOrder?.type === 'colonize' ? 'hold' : 'colonize',
                              targetPlanetId: undefined,
                            });
                          }}
                          title={
                            selectedFleetPlanet?.ownerId === null
                              ? `Colonizar (${selectedFleetPlanet.colonizeCost} cr)`
                              : 'Solo disponible en planetas neutrales'
                          }
                        >
                          <Flag size={13} />
                          Colonizar
                          {selectedFleetPlanet?.ownerId === null ? ` (${selectedFleetPlanet.colonizeCost})` : ''}
                        </button>

                        <button
                          type="button"
                          className={`btn btn-sm ${selectedOrder?.type === 'bombard' ? 'btn-crimson' : ''}`}
                          disabled={!canBombardHere}
                          onClick={() => {
                            click();
                            setMoveMode(false);
                            updateFleetOrder(selectedFleet.id, {
                              type: selectedOrder?.type === 'bombard' ? 'hold' : 'bombard',
                              targetPlanetId: undefined,
                            });
                          }}
                        >
                          <Crosshair size={13} />
                          Bombardear
                        </button>

                        <button
                          type="button"
                          className={`btn btn-sm ${selectedOrder?.type === 'hold' && !moveMode ? 'btn-cyan' : 'btn-ghost'}`}
                          onClick={() => {
                            click();
                            setMoveMode(false);
                            updateFleetOrder(selectedFleet.id, {
                              type: 'hold',
                              targetPlanetId: undefined,
                            });
                          }}
                        >
                          <Home size={13} />
                          Mantener
                        </button>
                      </div>

                      {moveMode && selectedFleetPlanet && (
                        <div className="badge badge-cyan" style={{ whiteSpace: 'normal', lineHeight: 1.35 }}>
                          Haz clic en cualquier planeta conectado a {selectedFleetPlanet.name} en el mapa estelar.
                        </div>
                      )}

                      <button
                        type="button"
                        className="btn btn-primary"
                        style={{ width: '100%' }}
                        onClick={() => {
                          click();
                          setBuildModalFleetId(selectedFleet.id);
                        }}
                      >
                        <Hammer size={14} />
                        Construir Naves ({selectedFleetQueuedShips > 0 ? `+${selectedFleetQueuedShips} en cola` : `${spendingBreakdown.remaining} cr`})
                      </button>

                      {/* Fleet composition summary */}
                      <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 8 }}>
                        <div className="telemetry-label" style={{ marginBottom: 4 }}>Composición Actual</div>
                        {selectedFleet.units.length === 0 && selectedFleetQueuedShips === 0 ? (
                          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>Sin naves asignadas.</div>
                        ) : (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                            {selectedFleet.units.map((s) => {
                              const bp = bpMap.get(s.blueprintId);
                              return (
                                <div key={s.blueprintId} className="cic-row-between" style={{ fontSize: 12 }}>
                                  <span>{bp?.name ?? s.blueprintId}</span>
                                  <span className="mono" style={{ color: 'var(--cyan)' }}>×{s.count}</span>
                                </div>
                              );
                            })}
                            {(selectedOrder?.builds ?? []).map((s) => {
                              const bp = bpMap.get(s.blueprintId);
                              return (
                                <div key={`q-${s.blueprintId}`} className="cic-row-between" style={{ fontSize: 12 }}>
                                  <span style={{ color: 'var(--amber)' }}>+ {bp?.name ?? s.blueprintId}</span>
                                  <span className="mono" style={{ color: 'var(--amber)' }}>×{s.count}</span>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>

          <div className="dock-footer">
            <div className="cic-row" style={{ gap: 8 }}>
              <button
                type="button"
                className="btn btn-cyan"
                style={{ flex: 1 }}
                onClick={() => {
                  click();
                  setShowResearch(true);
                }}
              >
                <FlaskConical size={14} />
                {draftResearchId ? 'Tech (1)' : 'Investigar'}
              </button>
              <button
                type="button"
                className="btn"
                style={{ flex: 1 }}
                onClick={() => {
                  click();
                  setShowDesigner(true);
                }}
              >
                <Wrench size={14} />
                Diseñar
              </button>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-lg"
              style={{ width: '100%' }}
              disabled={gameState.winner !== null}
              onClick={handleSubmit}
            >
              <Send size={15} />
              Enviar Turno {gameState.turn}
            </button>
          </div>
        </aside>

        {/* CENTER: Interactive SVG Star Map */}
        <section className="galaxy-map-stage" aria-label="Mapa Estelar Interactivo">
          <div className="galaxy-zoom-controls" aria-label="Zoom del mapa">
            <button
              type="button"
              className="btn btn-icon btn-sm"
              onClick={() => adjustMapZoom(0.35)}
              title="Acercar mapa"
              aria-label="Acercar mapa"
            >
              <ZoomIn size={14} />
            </button>
            <button
              type="button"
              className="btn btn-icon btn-sm"
              onClick={() => adjustMapZoom(-0.35)}
              disabled={mapZoom <= 1.01}
              title="Alejar mapa"
              aria-label="Alejar mapa"
            >
              <ZoomOut size={14} />
            </button>
            {mapZoom > 1.01 && (
              <button
                type="button"
                className="btn btn-icon btn-sm"
                onClick={resetMapView}
                title="Restablecer vista del mapa"
                aria-label="Restablecer vista"
              >
                <RotateCcw size={13} />
              </button>
            )}
          </div>
          <svg
            ref={mapSvgRef}
            className="galaxy-svg"
            viewBox={mapViewBox}
            preserveAspectRatio="xMidYMid meet"
            onPointerDown={handleMapPointerDown}
            onPointerMove={handleMapPointerMove}
            onPointerUp={handleMapPointerUp}
            onPointerCancel={handleMapPointerUp}
          >
            <defs>
              <marker
                id="order-arrow-head"
                markerWidth="8"
                markerHeight="8"
                refX="6"
                refY="3.5"
                orient="auto"
              >
                <polygon points="0 0, 7 3.5, 0 7" fill="#38bdf8" />
              </marker>
              <marker
                id="order-arrow-head-amber"
                markerWidth="8"
                markerHeight="8"
                refX="6"
                refY="3.5"
                orient="auto"
              >
                <polygon points="0 0, 7 3.5, 0 7" fill="#e8a838" />
              </marker>
            </defs>

            {/* Shaded Sector Zones */}
            {sectorRegions.map((reg) => (
              <g key={reg.sector.id}>
                <ellipse
                  cx={reg.cx}
                  cy={reg.cy}
                  rx={reg.rx}
                  ry={reg.ry}
                  fill={reg.color}
                  fillOpacity={reg.ownerId ? 0.085 : 0.045}
                  stroke={reg.color}
                  strokeOpacity={reg.ownerId ? 0.34 : 0.14}
                  strokeWidth={reg.ownerId ? 1.5 : 1}
                  strokeDasharray={reg.ownerId ? undefined : '5 5'}
                />
                <text
                  x={reg.cx}
                  y={reg.cy - reg.ry + 16}
                  textAnchor="middle"
                  fill={reg.color}
                  fillOpacity={0.72}
                  fontSize="10"
                  fontWeight="700"
                  letterSpacing="1.2"
                >
                  {reg.sector.name.toUpperCase()} (+{reg.sector.bonusYield})
                </text>
              </g>
            ))}

            {/* Jump Lanes */}
            {jumpLanes.map(([a, b]) => {
              const bothVisible = visiblePlanets.has(a.id) || visiblePlanets.has(b.id);
              const isMoveOption =
                moveMode &&
                selectedFleetPlanet &&
                ((a.id === selectedFleetPlanet.id && b.id !== selectedFleetPlanet.id) ||
                  (b.id === selectedFleetPlanet.id && a.id !== selectedFleetPlanet.id));
              return (
                <line
                  key={`${a.id}-${b.id}`}
                  x1={a.x}
                  y1={a.y}
                  x2={b.x}
                  y2={b.y}
                  stroke={isMoveOption ? '#38bdf8' : '#8fa3b8'}
                  strokeOpacity={isMoveOption ? 0.72 : bothVisible ? 0.25 : 0.1}
                  strokeWidth={isMoveOption ? 2.2 : 1.2}
                  strokeDasharray={isMoveOption ? '6 4' : undefined}
                />
              );
            })}

            {/* Dashed Order Arrows for pending move orders */}
            {player.fleets.map((f) => {
              const order = draftOrders[f.id];
              if (!order || order.type !== 'move' || !order.targetPlanetId || !f.planetId) {
                return null;
              }
              const fromP = gameState.planets[f.planetId];
              const toP = gameState.planets[order.targetPlanetId];
              if (!fromP || !toP) return null;

              const dx = toP.x - fromP.x;
              const dy = toP.y - fromP.y;
              const dist = Math.max(1, Math.hypot(dx, dy));
              const padStart = fromP.size + 6;
              const padEnd = toP.size + 10;
              const x1 = fromP.x + (dx / dist) * padStart;
              const y1 = fromP.y + (dy / dist) * padStart;
              const x2 = toP.x - (dx / dist) * padEnd;
              const y2 = toP.y - (dy / dist) * padEnd;
              const isSelected = selectedFleet?.id === f.id;

              return (
                <line
                  key={`arrow-${f.id}`}
                  x1={x1}
                  y1={y1}
                  x2={x2}
                  y2={y2}
                  stroke={isSelected ? '#e8a838' : '#38bdf8'}
                  strokeWidth={isSelected ? 2.8 : 2}
                  strokeDasharray="7 5"
                  markerEnd={isSelected ? 'url(#order-arrow-head-amber)' : 'url(#order-arrow-head)'}
                />
              );
            })}

            {/* Planets */}
            {Object.values(gameState.planets).map((planet) => {
              const isVisible = visiblePlanets.has(planet.id);
              const isInspected = inspectedPlanet?.id === planet.id;
              const isValidMoveTarget =
                moveMode &&
                selectedFleetPlanet !== undefined &&
                selectedFleetPlanet.neighbors.includes(planet.id);

              const ownerColor =
                planet.ownerId === activePlayerId
                  ? '#38bdf8'
                  : planet.ownerId === opponentId
                    ? '#f43f5e'
                    : '#64748b';
              const planetFill = isVisible
                ? sanitizeCicColor(planet.color, planet.isArtifact)
                : '#1c2635';

              const friendlyHere = friendlyFleetsByPlanet.get(planet.id) ?? [];
              const enemyHere = enemyFleetsByPlanet.get(planet.id) ?? [];

              return (
                <g
                  key={planet.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() => handlePlanetClick(planet)}
                >
                  {/* Valid move target ring */}
                  {isValidMoveTarget && (
                    <circle
                      cx={planet.x}
                      cy={planet.y}
                      r={planet.size + 11}
                      fill="rgba(56, 189, 248, 0.1)"
                      stroke="#38bdf8"
                      strokeWidth={1.8}
                      strokeDasharray="4 3"
                    />
                  )}

                  {/* Artifact World gleaming diamond + crown ring */}
                  {planet.isArtifact && (
                    <g>
                      <polygon
                        points={`${planet.x},${planet.y - planet.size - 10} ${planet.x + planet.size + 10},${planet.y} ${planet.x},${planet.y + planet.size + 10} ${planet.x - planet.size - 10},${planet.y}`}
                        fill="rgba(232, 168, 56, 0.09)"
                        stroke="#e8a838"
                        strokeWidth={1.6}
                      />
                    </g>
                  )}

                  {/* Ownership ring */}
                  {isVisible && planet.ownerId && (
                    <circle
                      cx={planet.x}
                      cy={planet.y}
                      r={planet.size + 4.5}
                      fill="none"
                      stroke={ownerColor}
                      strokeWidth={2.2}
                    />
                  )}

                  {/* Selection ring */}
                  {isInspected && (
                    <circle
                      cx={planet.x}
                      cy={planet.y}
                      r={planet.size + 8}
                      fill="none"
                      stroke="#edf2f7"
                      strokeOpacity={0.75}
                      strokeWidth={1.2}
                    />
                  )}

                  {/* Planet body */}
                  <circle
                    cx={planet.x}
                    cy={planet.y}
                    r={planet.size}
                    fill={planetFill}
                    fillOpacity={isVisible ? 0.92 : 0.45}
                    stroke={isVisible ? '#edf2f7' : '#5b6e84'}
                    strokeOpacity={isVisible ? 0.35 : 0.35}
                    strokeWidth={1}
                  />

                  {/* Planet Name & Yield */}
                  <text
                    x={planet.x}
                    y={planet.y + planet.size + 15}
                    textAnchor="middle"
                    fill={isVisible ? '#edf2f7' : '#5b6e84'}
                    fontSize="11"
                    fontWeight={planet.isArtifact ? '700' : '600'}
                  >
                    {planet.name}
                  </text>
                  <text
                    x={planet.x}
                    y={planet.y + planet.size + 27}
                    textAnchor="middle"
                    fill={planet.isArtifact ? '#e8a838' : '#8fa3b8'}
                    fontSize="9.5"
                    fontFamily="var(--font-mono)"
                  >
                    {planet.isArtifact ? `+${planet.vpPerTurn} VP · ` : ''}
                    +{planet.resourceYield} cr
                  </text>

                  {/* Friendly Fleet Badges (1..4) */}
                  {friendlyHere.map((f, idx) => {
                    const bx = planet.x - planet.size - 10 + idx * 17;
                    const by = planet.y - planet.size - 8;
                    const isSelectedF = selectedFleet?.id === f.id;
                    return (
                      <g key={f.id}>
                        <rect
                          x={bx - 8}
                          y={by - 8}
                          width={16}
                          height={16}
                          rx={3}
                          fill={isSelectedF ? '#e8a838' : '#38bdf8'}
                          stroke="#080c12"
                          strokeWidth={1.2}
                        />
                        <text
                          x={bx}
                          y={by + 3.5}
                          textAnchor="middle"
                          fill="#080c12"
                          fontSize="10"
                          fontWeight="800"
                          fontFamily="var(--font-mono)"
                        >
                          {f.index + 1}
                        </text>
                      </g>
                    );
                  })}

                  {/* Visible Enemy Fleet Badges */}
                  {enemyHere.map((f, idx) => {
                    const bx = planet.x + planet.size + 8 - idx * 16;
                    const by = planet.y - planet.size - 8;
                    return (
                      <g key={f.id}>
                        <polygon
                          points={`${bx},${by - 9} ${bx + 8},${by + 7} ${bx - 8},${by + 7}`}
                          fill="#f43f5e"
                          stroke="#080c12"
                          strokeWidth={1.2}
                        />
                        <text
                          x={bx}
                          y={by + 4}
                          textAnchor="middle"
                          fill="#edf2f7"
                          fontSize="8.5"
                          fontWeight="800"
                          fontFamily="var(--font-mono)"
                        >
                          {f.index + 1}
                        </text>
                      </g>
                    );
                  })}
                </g>
              );
            })}
          </svg>

          {/* Bottom Map Telemetry Strip */}
          {inspectedPlanet && (
            <div className="map-overlay-strip">
              <div className="cic-row" style={{ gap: 12 }}>
                <strong style={{ fontSize: 13.5 }}>{inspectedPlanet.name}</strong>
                {inspectedPlanet.isArtifact && (
                  <span className="badge badge-amber">Planeta Artefacto (+{inspectedPlanet.vpPerTurn} VP/t)</span>
                )}
                <span className="badge mono">+{inspectedPlanet.resourceYield} cr/t</span>
                {inspectedPlanet.ownerId === null && (
                  <span className="badge badge-emerald mono">Colonizar: {inspectedPlanet.colonizeCost} cr</span>
                )}
                <span className="badge">
                  {!visiblePlanets.has(inspectedPlanet.id)
                    ? 'Niebla de Guerra'
                    : inspectedPlanet.ownerId === activePlayerId
                      ? 'Colonia Propia'
                      : inspectedPlanet.ownerId === opponentId
                        ? `Colonia de ${opponent.name}`
                        : 'Neutral'}
                </span>
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                {moveMode ? 'Modo Movimiento: haz clic en un planeta conectado.' : 'Selecciona una flota o planeta para inspeccionar.'}
              </div>
            </div>
          )}

          {/* Winner Overlay */}
          {gameState.winner !== null && (
            <div className="winner-overlay">
              <div className="winner-card">
                <div style={{ display: 'flex', justifyContent: 'center' }}>
                  <div className="cic-brand-mark" style={{ width: 48, height: 48 }}>
                    <Trophy size={24} />
                  </div>
                </div>
                <h2 style={{ margin: 0, fontSize: 24, letterSpacing: '0.08em', textTransform: 'uppercase' }}>
                  {gameState.winner === 'draw'
                    ? 'Empate Galáctico'
                    : `Victoria: ${gameState.players[gameState.winner].name}`}
                </h2>
                <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
                  {gameState.winReason ?? 'La campaña ha concluido.'}
                </p>
                <div className="telemetry-grid">
                  <div className="telemetry-cell">
                    <div className="telemetry-label">{gameState.players.p1.name}</div>
                    <div className="telemetry-value mono" style={{ color: 'var(--cyan)' }}>
                      {gameState.players.p1.victoryPoints} VP
                    </div>
                  </div>
                  <div className="telemetry-cell">
                    <div className="telemetry-label">{gameState.players.p2.name}</div>
                    <div className="telemetry-value mono" style={{ color: 'var(--amber)' }}>
                      {gameState.players.p2.victoryPoints} VP
                    </div>
                  </div>
                </div>
                <div className="cic-row" style={{ justifyContent: 'center', marginTop: 6 }}>
                  <button
                    type="button"
                    className="btn btn-primary btn-lg"
                    onClick={() => {
                      click();
                      onExitToMenu();
                    }}
                  >
                    Volver al Menú Principal
                  </button>
                </div>
              </div>
            </div>
          )}
        </section>

        {/* RIGHT DOCK: Battle Reports, Enemy Intel, Turn Log */}
        <aside className="cic-dock cic-dock-right">
          <div className="panel-header">
            <h2 className="panel-title cic-row">
              <Film size={14} color="var(--amber)" />
              Informes de Batalla ({sortedBattles.length})
            </h2>
          </div>

          <div className="dock-scroll">
            {sortedBattles.length === 0 ? (
              <div className="intel-card" style={{ color: 'var(--text-secondary)' }}>
                Aún no se han producido combates. Cuando tus flotas choquen con fuerzas enemigas, aquí aparecerá el
                botón <strong>VER BATALLA 3D</strong>.
              </div>
            ) : (
              sortedBattles.map((report) => {
                const isRecent = report.turn >= gameState.turn - 1;
                const attackerName = gameState.players[report.attackerId].name;
                const defenderName = gameState.players[report.defenderId].name;
                const winnerLabel =
                  report.winner === 'draw'
                    ? 'Empate'
                    : report.winner === 'attacker'
                      ? `Ganó ${attackerName}`
                      : `Ganó ${defenderName}`;
                return (
                  <div key={report.id} className={`battle-report-card ${isRecent ? 'recent' : ''}`}>
                    <div className="cic-row-between">
                      <strong style={{ fontSize: 13 }}>{report.planetName}</strong>
                      <span className={`badge mono ${isRecent ? 'badge-amber' : ''}`}>
                        T{report.turn}
                      </span>
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                      {winnerLabel} · Valor:{' '}
                      <span className="mono">
                        {report.attackerValueAfter}/{report.attackerValueBefore} vs{' '}
                        {report.defenderValueAfter}/{report.defenderValueBefore}
                      </span>
                    </div>
                    <button
                      type="button"
                      className={`btn btn-sm ${isRecent ? 'btn-primary' : 'btn-cyan'}`}
                      style={{ width: '100%' }}
                      onClick={() => {
                        soundEngine.unlock();
                        soundEngine.playTurnSubmit();
                        onWatchBattle(report);
                      }}
                    >
                      <Film size={13} />
                      VER BATALLA 3D
                    </button>
                  </div>
                );
              })
            )}

            {/* Enemy Intel Panel */}
            <div className="panel">
              <div className="panel-header">
                <h3 className="panel-title cic-row">
                  <Eye size={13} color="var(--cyan)" />
                  Inteligencia Enemiga ({intelEntries.length})
                </h3>
              </div>
              <div className="panel-body cic-stack" style={{ gap: 8 }}>
                {intelEntries.length === 0 ? (
                  <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    Escanea o combate flotas enemigas para revelar sus planos y diseñar counters exactos.
                  </div>
                ) : (
                  intelEntries.map((intel) => (
                    <div key={intel.fleetId} className="intel-card">
                      <div className="cic-row-between" style={{ marginBottom: 4 }}>
                        <strong style={{ color: 'var(--crimson)' }}>{intel.fleetId}</strong>
                        <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                          Visto T{intel.turnObserved}
                        </span>
                      </div>
                      {intel.blueprints.map((bp) => {
                        const stack = intel.estimatedStacks.find((s) => s.blueprintId === bp.id);
                        return (
                          <div key={bp.id} className="cic-row-between" style={{ fontSize: 11.5 }}>
                            <span>
                              {bp.name}{' '}
                              <span style={{ color: 'var(--text-muted)' }}>
                                ({HULLS[bp.hullId].name} · {WEAPONS[bp.weaponId].name})
                              </span>
                            </span>
                            {stack && <span className="mono">×{stack.count}</span>}
                          </div>
                        );
                      })}
                    </div>
                  ))
                )}
              </div>
            </div>

            {/* Recent Turn Log */}
            <div className="panel">
              <div className="panel-header">
                <h3 className="panel-title">Bitácora CIC</h3>
              </div>
              <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {gameState.turnLog.slice(-8).reverse().map((line, i) => (
                  <div key={i} style={{ fontSize: 11.5, color: 'var(--text-secondary)', display: 'flex', gap: 6 }}>
                    <ArrowRight size={12} style={{ flexShrink: 0, marginTop: 3, color: 'var(--text-muted)' }} />
                    <span>{line}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </aside>
      </div>

      {/* Mobile Bottom Navigation Bar (shown <=900px only via CSS) */}
      <nav className="mobile-galaxy-tabs" aria-label="Navegación táctica móvil">
        <button
          type="button"
          className={`mobile-tab-btn ${mobileTab === 'map' ? 'is-active' : ''}`}
          onClick={() => {
            click();
            setMobileTab('map');
          }}
        >
          <MapIcon size={16} />
          <span>Mapa</span>
        </button>
        <button
          type="button"
          className={`mobile-tab-btn ${mobileTab === 'fleets' ? 'is-active' : ''}`}
          onClick={() => {
            click();
            setMobileTab('fleets');
          }}
        >
          <Layers size={16} />
          <span>Flotas</span>
        </button>
        <button
          type="button"
          className={`mobile-tab-btn ${mobileTab === 'intel' ? 'is-active' : ''}`}
          onClick={() => {
            click();
            setMobileTab('intel');
          }}
        >
          <Film size={16} />
          <span>Intel{sortedBattles.length > 0 ? ` (${sortedBattles.length})` : ''}</span>
        </button>
        <button
          type="button"
          className="btn btn-primary btn-sm mobile-tab-submit"
          disabled={gameState.winner !== null}
          onClick={handleSubmit}
        >
          <Send size={13} />
          <span>T{gameState.turn}</span>
        </button>
      </nav>

      {/* Modals */}
      {showDesigner && (
        <ShipDesignerModal
          factionId={player.factionId}
          unlockedTechs={player.unlockedTechs}
          existingBlueprints={allPlayerBlueprints}
          onCreateBlueprint={(bp) => setDraftNewBlueprints((prev) => [...prev, bp])}
          onClose={() => setShowDesigner(false)}
        />
      )}

      {showResearch && (
        <ResearchModal
          factionId={player.factionId}
          unlockedTechs={player.unlockedTechs}
          selectedTechId={draftResearchId}
          availableCredits={spendingBreakdown.remaining}
          onSelectTech={(tid) => setDraftResearchId(tid)}
          onClose={() => setShowResearch(false)}
        />
      )}

      {buildModalFleet && (
        <FleetBuildModal
          fleet={buildModalFleet}
          blueprints={allPlayerBlueprints}
          availableCredits={spendingBreakdown.remaining}
          draftBuilds={draftOrders[buildModalFleet.id]?.builds ?? []}
          onSaveBuilds={(builds: FleetUnitStack[]) =>
            updateFleetOrder(buildModalFleet.id, { builds })
          }
          onClose={() => setBuildModalFleetId(null)}
        />
      )}
    </div>
  );
};
