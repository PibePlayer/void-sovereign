import os from 'os';
import { pathToFileURL } from 'url';
import { WebSocket, WebSocketServer } from 'ws';
import type {
  FactionId,
  GameState,
  PlayerId,
  TurnResolutionResult,
  TurnSubmission,
} from '../src/core/types';
import {
  createNewMatch,
  getVisiblePlanetIds,
  resolveTurn,
} from '../src/core/strategy/gameEngine';

interface CreateMatchMessage {
  type: 'CREATE_MATCH';
  mapId?: string;
  playerName?: string;
  factionId?: FactionId;
  vpToWin?: number;
}

interface JoinMatchMessage {
  type: 'JOIN_MATCH';
  roomCode: string;
  playerName?: string;
  factionId?: FactionId;
}

interface RejoinMatchMessage {
  type: 'REJOIN_MATCH';
  roomCode: string;
  playerId: PlayerId;
}

interface SubmitTurnMessage {
  type: 'SUBMIT_TURN';
  roomCode: string;
  playerId: PlayerId;
  submission: TurnSubmission;
}

interface PingMessage {
  type: 'PING';
}

type ClientMessage =
  | CreateMatchMessage
  | JoinMatchMessage
  | RejoinMatchMessage
  | SubmitTurnMessage
  | PingMessage;

interface MatchRoom {
  roomCode: string;
  mapId: string;
  vpToWin: number;
  p1Name: string;
  p1Faction: FactionId;
  p2Name?: string;
  p2Faction?: FactionId;
  state: GameState | null;
  sockets: Partial<Record<PlayerId, WebSocket>>;
  pendingSubmissions: Partial<Record<PlayerId, TurnSubmission>>;
  createdAt: number;
}

const VALID_FACTIONS = new Set<FactionId>(['vaelori', 'ironclad', 'klyx']);
const ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateRoomCode(existing: Map<string, MatchRoom>): string {
  for (let attempt = 0; attempt < 100; attempt++) {
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += ROOM_CHARS[Math.floor(Math.random() * ROOM_CHARS.length)];
    }
    if (!existing.has(code)) return code;
  }
  return `VS${Date.now().toString(36).toUpperCase().slice(-4)}`;
}

function sendJson(ws: WebSocket | undefined, payload: Record<string, unknown>): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify(payload));
}

function sanitizeStateForPlayer(state: GameState, playerId: PlayerId): GameState {
  const visible = getVisiblePlanetIds(state, playerId);
  const opponentId: PlayerId = playerId === 'p1' ? 'p2' : 'p1';
  const opponent = state.players[opponentId];

  const maskedOpponentFleets = opponent.fleets.map((fleet) => {
    const isVisible = fleet.planetId !== null && visible.has(fleet.planetId);
    if (isVisible) {
      return fleet;
    }
    return {
      ...fleet,
      planetId: null,
      units: [],
      totalValue: 0,
    };
  });

  return {
    ...state,
    players: {
      ...state.players,
      [opponentId]: {
        ...opponent,
        credits: 0,
        researchingTechId: null,
        fleets: maskedOpponentFleets,
        enemyIntel: {},
      },
    },
  };
}

function getLocalLanAddresses(): string[] {
  const nets = os.networkInterfaces();
  const addrs: string[] = [];
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const net of entries) {
      if (net.family === 'IPv4' && !net.internal) {
        addrs.push(net.address);
      }
    }
  }
  return addrs;
}

export function startAsyncServer(
  port = Number(process.env.PORT ?? 8787),
  host = process.env.HOST ?? '0.0.0.0',
): WebSocketServer {
  const rooms = new Map<string, MatchRoom>();
  const wss = new WebSocketServer({ port, host });

  wss.on('listening', () => {
    console.log(`[Void Sovereign Async Server] Listening on ws://${host}:${port}`);
    const lanAddrs = getLocalLanAddresses();
    for (const addr of lanAddrs) {
      console.log(`  LAN endpoint: ws://${addr}:${port}`);
    }
  });

  wss.on('connection', (ws: WebSocket) => {
    ws.on('message', (raw) => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(raw.toString()) as ClientMessage;
      } catch {
        sendJson(ws, { type: 'ERROR', message: 'Invalid JSON payload' });
        return;
      }

      switch (msg.type) {
        case 'PING': {
          sendJson(ws, { type: 'PONG', timestamp: Date.now() });
          break;
        }

        case 'CREATE_MATCH': {
          const faction: FactionId =
            msg.factionId && VALID_FACTIONS.has(msg.factionId) ? msg.factionId : 'vaelori';
          const roomCode = generateRoomCode(rooms);
          const room: MatchRoom = {
            roomCode,
            mapId: msg.mapId ?? 'twin_crucible',
            vpToWin: typeof msg.vpToWin === 'number' && msg.vpToWin > 0 ? msg.vpToWin : 25,
            p1Name: (msg.playerName ?? 'Commander 1').trim() || 'Commander 1',
            p1Faction: faction,
            state: null,
            sockets: { p1: ws },
            pendingSubmissions: {},
            createdAt: Date.now(),
          };
          rooms.set(roomCode, room);

          sendJson(ws, {
            type: 'MATCH_CREATED',
            roomCode,
            playerId: 'p1',
            mapId: room.mapId,
          });
          break;
        }

        case 'JOIN_MATCH': {
          const code = (msg.roomCode ?? '').trim().toUpperCase();
          const room = rooms.get(code);
          if (!room) {
            sendJson(ws, { type: 'ERROR', message: `Room ${code} not found` });
            return;
          }
          if (room.state !== null) {
            sendJson(ws, {
              type: 'ERROR',
              message: `Room ${code} already started; use REJOIN_MATCH`,
            });
            return;
          }

          const faction: FactionId =
            msg.factionId && VALID_FACTIONS.has(msg.factionId) ? msg.factionId : 'ironclad';
          room.p2Name = (msg.playerName ?? 'Commander 2').trim() || 'Commander 2';
          room.p2Faction = faction;
          room.sockets.p2 = ws;

          const state = createNewMatch({
            matchId: room.roomCode,
            mapId: room.mapId,
            mode: 'online',
            p1Name: room.p1Name,
            p2Name: room.p2Name,
            p1Faction: room.p1Faction,
            p2Faction: room.p2Faction,
            vpToWin: room.vpToWin,
          });
          room.state = state;

          for (const pid of ['p1', 'p2'] as PlayerId[]) {
            sendJson(room.sockets[pid], {
              type: 'MATCH_STARTED',
              roomCode: room.roomCode,
              playerId: pid,
              state: sanitizeStateForPlayer(state, pid),
              visiblePlanetIds: Array.from(getVisiblePlanetIds(state, pid)),
            });
          }
          break;
        }

        case 'REJOIN_MATCH': {
          const code = (msg.roomCode ?? '').trim().toUpperCase();
          const room = rooms.get(code);
          if (!room) {
            sendJson(ws, { type: 'ERROR', message: `Room ${code} not found` });
            return;
          }
          const pid = msg.playerId;
          if (pid !== 'p1' && pid !== 'p2') {
            sendJson(ws, { type: 'ERROR', message: 'Invalid playerId' });
            return;
          }

          room.sockets[pid] = ws;
          if (!room.state) {
            sendJson(ws, {
              type: 'MATCH_CREATED',
              roomCode: room.roomCode,
              playerId: pid,
              mapId: room.mapId,
            });
            return;
          }

          sendJson(ws, {
            type: 'MATCH_SYNC',
            roomCode: room.roomCode,
            playerId: pid,
            state: sanitizeStateForPlayer(room.state, pid),
            visiblePlanetIds: Array.from(getVisiblePlanetIds(room.state, pid)),
            hasSubmittedCurrentTurn: Boolean(room.pendingSubmissions[pid]),
            opponentSubmittedCurrentTurn: Boolean(
              room.pendingSubmissions[pid === 'p1' ? 'p2' : 'p1'],
            ),
          });
          break;
        }

        case 'SUBMIT_TURN': {
          const code = (msg.roomCode ?? '').trim().toUpperCase();
          const room = rooms.get(code);
          if (!room || !room.state) {
            sendJson(ws, { type: 'ERROR', message: `Active match ${code} not found` });
            return;
          }

          const pid = msg.playerId;
          if (pid !== 'p1' && pid !== 'p2') {
            sendJson(ws, { type: 'ERROR', message: 'Invalid playerId' });
            return;
          }
          if (room.state.winner) {
            sendJson(ws, { type: 'ERROR', message: 'Match has already ended' });
            return;
          }
          if (!msg.submission || msg.submission.turn !== room.state.turn) {
            sendJson(ws, {
              type: 'ERROR',
              message: `Turn mismatch: expected turn ${room.state.turn}`,
            });
            return;
          }

          room.sockets[pid] = ws;
          room.pendingSubmissions[pid] = {
            ...msg.submission,
            playerId: pid,
          };

          const opponentId: PlayerId = pid === 'p1' ? 'p2' : 'p1';
          const bothReady = Boolean(room.pendingSubmissions.p1 && room.pendingSubmissions.p2);

          sendJson(ws, {
            type: 'TURN_ACCEPTED',
            roomCode: room.roomCode,
            turn: room.state.turn,
            waitingForOpponent: !bothReady,
          });

          if (!bothReady) {
            sendJson(room.sockets[opponentId], {
              type: 'OPPONENT_READY',
              roomCode: room.roomCode,
              turn: room.state.turn,
            });
            return;
          }

          const p1Sub = room.pendingSubmissions.p1!;
          const p2Sub = room.pendingSubmissions.p2!;
          let result: TurnResolutionResult;
          try {
            result = resolveTurn(room.state, p1Sub, p2Sub);
          } catch (err) {
            sendJson(room.sockets.p1, {
              type: 'ERROR',
              message: err instanceof Error ? err.message : 'Turn resolution failed',
            });
            sendJson(room.sockets.p2, {
              type: 'ERROR',
              message: err instanceof Error ? err.message : 'Turn resolution failed',
            });
            return;
          }

          room.state = result.nextState;
          room.pendingSubmissions = {};

          for (const targetPid of ['p1', 'p2'] as PlayerId[]) {
            sendJson(room.sockets[targetPid], {
              type: 'TURN_RESOLVED',
              roomCode: room.roomCode,
              turn: result.nextState.turn,
              state: sanitizeStateForPlayer(result.nextState, targetPid),
              visiblePlanetIds: Array.from(getVisiblePlanetIds(result.nextState, targetPid)),
              newBattles: result.newBattles,
              eventsLog: result.eventsLog,
            });
          }
          break;
        }
      }
    });

    ws.on('close', () => {
      for (const room of rooms.values()) {
        if (room.sockets.p1 === ws) delete room.sockets.p1;
        if (room.sockets.p2 === ws) delete room.sockets.p2;
      }
    });
  });

  const shutdown = () => {
    console.log('\n[Void Sovereign Async Server] Shutting down...');
    wss.close(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  return wss;
}

const isDirectEntry =
  typeof process !== 'undefined' &&
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
  startAsyncServer();
}
