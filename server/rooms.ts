import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import { WebSocket, WebSocketServer } from 'ws';
import {
  CarCustomization,
  CarSpecId,
  VALID_CAR_IDS,
  getCarSpec,
  sanitizeCustomization,
} from '../src/game/vehicles.ts';
import {
  CarUpgrades,
  SoloGameMode,
  VALID_GAME_MODES,
  computeUpgradedSpec,
  sanitizeUpgrades,
} from '../src/game/progression.ts';
import { extractSessionCookie, verifyAuthToken, verifySessionId } from './auth.ts';
import { findUserById } from './db.ts';

export type RoomStatus = 'LOBBY' | 'COUNTDOWN' | 'RACING' | 'FINISHED';

export interface RaceFeedItem {
  id: string;
  text: string;
  tone: 'amber' | 'crimson' | 'emerald' | 'slate';
  at: number;
}

export interface RoomPlayerState {
  userId: number;
  username: string;
  avatar: string | null;
  carSpec: CarSpecId;
  customization: CarCustomization;
  upgrades: CarUpgrades;
  ready: boolean;
  connected: boolean;
  xOffset: number;
  distanceKm: number;
  speedKmh: number;
  score: number;
  armor: number;
  maxArmor: number;
  isNitroActive: boolean;
  nearMissCount: number;
  takedowns: number;
  peakSpeedKmh: number;
  sector: number;
  finished: boolean;
  wrecked: boolean;
}

interface Room {
  code: string;
  hostUserId: number;
  status: RoomStatus;
  gameMode: SoloGameMode;
  isPublic: boolean;
  trackSeed: number;
  countdownValue: number;
  countdownTimer: ReturnType<typeof setInterval> | null;
  raceTimeoutTimer: ReturnType<typeof setTimeout> | null;
  quickMatchTimer: ReturnType<typeof setTimeout> | null;
  players: Map<number, RoomPlayerState>;
  sockets: Map<number, WebSocket>;
  feed: RaceFeedItem[];
  lastLeaderUserId: number | null;
  createdAt: number;
}

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_PLAYERS_PER_ROOM = 4;

const rooms = new Map<string, Room>();
const socketToMeta = new Map<
  WebSocket,
  { userId: number; username: string; avatar: string | null; roomCode: string | null }
>();

function resolveCarId(raw: unknown): CarSpecId {
  return typeof raw === 'string' && VALID_CAR_IDS.has(raw) ? raw : 'apex';
}

function resolveGameMode(raw: unknown): SoloGameMode {
  return typeof raw === 'string' && VALID_GAME_MODES.has(raw as SoloGameMode)
    ? (raw as SoloGameMode)
    : 'classic';
}

function computeRoomArmor(carSpec: CarSpecId, upgrades: CarUpgrades, gameMode: SoloGameMode): number {
  if (gameMode === 'hardcore') return 1;
  return computeUpgradedSpec(getCarSpec(carSpec), upgrades).maxArmor;
}

function generateRoomCode(): string {
  for (let attempt = 0; attempt < 20; attempt++) {
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += ROOM_ALPHABET[Math.floor(Math.random() * ROOM_ALPHABET.length)];
    }
    if (!rooms.has(code)) return code;
  }
  return `R${Date.now().toString(36).slice(-5).toUpperCase()}`;
}

function serializeRoom(room: Room) {
  return {
    code: room.code,
    hostUserId: room.hostUserId,
    status: room.status,
    gameMode: room.gameMode,
    isPublic: room.isPublic,
    trackSeed: room.trackSeed,
    countdownValue: room.countdownValue,
    players: Array.from(room.players.values()),
    feed: room.feed.slice(-8),
  };
}

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastRoom(room: Room, payload: unknown, exceptUserId?: number): void {
  const serialized = JSON.stringify(payload);
  for (const [uid, sock] of room.sockets.entries()) {
    if (exceptUserId !== undefined && uid === exceptUserId) continue;
    if (sock.readyState === WebSocket.OPEN) {
      sock.send(serialized);
    }
  }
}

function pushFeedItem(
  room: Room,
  text: string,
  tone: RaceFeedItem['tone'] = 'slate',
  broadcastNow = true
): void {
  const item: RaceFeedItem = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    text,
    tone,
    at: Date.now(),
  };
  room.feed.push(item);
  if (room.feed.length > 10) {
    room.feed = room.feed.slice(-10);
  }
  if (broadcastNow) {
    broadcastRoom(room, { type: 'room:feed', item, feed: room.feed.slice(-8) });
  }
}

function cleanupRoomTimers(room: Room): void {
  if (room.countdownTimer) {
    clearInterval(room.countdownTimer);
    room.countdownTimer = null;
  }
  if (room.raceTimeoutTimer) {
    clearTimeout(room.raceTimeoutTimer);
    room.raceTimeoutTimer = null;
  }
  if (room.quickMatchTimer) {
    clearTimeout(room.quickMatchTimer);
    room.quickMatchTimer = null;
  }
}

function startRoomCountdown(room: Room): void {
  if (room.status !== 'LOBBY') return;

  cleanupRoomTimers(room);
  room.status = 'COUNTDOWN';
  room.trackSeed = Math.floor(Math.random() * 1_000_000) + 1;
  room.countdownValue = 3;
  room.lastLeaderUserId = null;

  const laneOffsets = [-0.65, -0.22, 0.22, 0.65];
  let slot = 0;
  for (const p of room.players.values()) {
    const maxArmor = computeRoomArmor(p.carSpec, p.upgrades, room.gameMode);
    p.xOffset = laneOffsets[slot % laneOffsets.length];
    p.distanceKm = 0;
    p.speedKmh = 0;
    p.score = 0;
    p.maxArmor = maxArmor;
    p.armor = maxArmor;
    p.isNitroActive = false;
    p.nearMissCount = 0;
    p.takedowns = 0;
    p.peakSpeedKmh = 0;
    p.sector = 1;
    p.finished = false;
    p.wrecked = false;
    slot += 1;
  }

  pushFeedItem(room, `Race launching (${room.gameMode.toUpperCase()})`, 'amber', false);
  broadcastRoom(room, { type: 'room:update', room: serializeRoom(room) });

  room.countdownTimer = setInterval(() => {
    room.countdownValue -= 1;
    if (room.countdownValue <= 0) {
      if (room.countdownTimer) {
        clearInterval(room.countdownTimer);
        room.countdownTimer = null;
      }
      room.status = 'RACING';
      room.countdownValue = 0;
      broadcastRoom(room, { type: 'room:race_start', room: serializeRoom(room) });

      room.raceTimeoutTimer = setTimeout(() => {
        finishRace(room);
      }, 5 * 60 * 1000);
    } else {
      broadcastRoom(room, {
        type: 'room:countdown',
        countdownValue: room.countdownValue,
        room: serializeRoom(room),
      });
    }
  }, 1000);
}

function scheduleQuickMatchAutoStart(room: Room): void {
  if (!room.isPublic || room.status !== 'LOBBY' || room.players.size < 2) return;
  if (room.quickMatchTimer) return;
  pushFeedItem(room, 'Grid matched! Launching in 5s...', 'emerald', true);
  room.quickMatchTimer = setTimeout(() => {
    room.quickMatchTimer = null;
    if (room.status === 'LOBBY' && room.players.size >= 2) {
      startRoomCountdown(room);
    }
  }, 5000);
}

function leaveCurrentRoom(ws: WebSocket): void {
  const meta = socketToMeta.get(ws);
  if (!meta || !meta.roomCode) return;

  const room = rooms.get(meta.roomCode);
  meta.roomCode = null;
  if (!room) return;

  room.sockets.delete(meta.userId);
  room.players.delete(meta.userId);

  if (room.players.size === 0) {
    cleanupRoomTimers(room);
    rooms.delete(room.code);
    return;
  }

  if (room.players.size < 2 && room.quickMatchTimer) {
    clearTimeout(room.quickMatchTimer);
    room.quickMatchTimer = null;
  }

  if (room.hostUserId === meta.userId) {
    const nextPlayer = room.players.values().next().value;
    if (nextPlayer) {
      room.hostUserId = nextPlayer.userId;
    }
  }

  pushFeedItem(room, `@${meta.username} left the room`, 'slate', false);

  if (room.status === 'RACING') {
    checkAllFinished(room);
  }

  broadcastRoom(room, { type: 'room:update', room: serializeRoom(room) });
}

function finishRace(room: Room): void {
  if (room.status === 'FINISHED') return;
  cleanupRoomTimers(room);
  room.status = 'FINISHED';

  const standings = Array.from(room.players.values())
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.distanceKm - a.distanceKm;
    })
    .map((p, idx) => ({
      rank: idx + 1,
      userId: p.userId,
      username: p.username,
      carSpec: p.carSpec,
      score: Math.round(p.score),
      distanceKm: Number(p.distanceKm.toFixed(2)),
      peakSpeedKmh: Math.round(p.peakSpeedKmh),
      nearMissCount: p.nearMissCount,
      takedowns: p.takedowns,
      sector: p.sector,
      wrecked: p.wrecked,
    }));

  if (standings.length > 0) {
    pushFeedItem(room, `@${standings[0].username} wins P1!`, 'amber', false);
  }

  broadcastRoom(room, {
    type: 'room:finished',
    room: serializeRoom(room),
    standings,
  });
}

function checkAllFinished(room: Room): void {
  if (room.status !== 'RACING') return;
  const players = Array.from(room.players.values());
  if (players.length > 0 && players.every((p) => p.finished || !p.connected)) {
    finishRace(room);
  }
}

export function roomExists(code: string): { exists: boolean; status?: RoomStatus; playerCount?: number } {
  const normalized = code.trim().toUpperCase();
  const room = rooms.get(normalized);
  if (!room) return { exists: false };
  return {
    exists: true,
    status: room.status,
    playerCount: room.players.size,
  };
}

export function attachMultiplayerWebSocket(server: {
  on: (event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void) => void;
}): void {
  const wss = new WebSocketServer({ noServer: true });
  const aliveSockets = new WeakMap<WebSocket, boolean>();
  const socketCookieSessions = new WeakMap<WebSocket, string>();

  wss.on('error', (err) => {
    console.error('WebSocketServer error:', err);
  });

  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (aliveSockets.get(client) === false) {
        client.terminate();
        continue;
      }
      aliveSockets.set(client, false);
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.ping();
        } catch {
          client.terminate();
        }
      }
    }
  }, 25_000);

  wss.on('close', () => {
    clearInterval(heartbeat);
  });

  server.on('upgrade', (req, socket, head) => {
    const rawUrl = req.url ?? '/';
    const pathname = (rawUrl.split('?')[0] || '/').replace(/\/+$/, '') || '/';
    if (pathname !== '/ws') {
      return;
    }

    socket.on('error', () => {
      // Ignore aborted handshake socket errors so the Node process stays alive
    });

    try {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    } catch (err) {
      console.error('WebSocket upgrade error:', err);
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
  });

  wss.on('connection', (ws, req) => {
    aliveSockets.set(ws, true);
    const cookieSession = extractSessionCookie(req);
    if (cookieSession) {
      socketCookieSessions.set(ws, cookieSession);
    }

    ws.on('pong', () => {
      aliveSockets.set(ws, true);
    });

    ws.on('error', (err) => {
      console.error('WebSocket client error:', err.message);
      leaveCurrentRoom(ws);
      socketToMeta.delete(ws);
    });

    ws.on('message', async (raw) => {
      aliveSockets.set(ws, true);
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        sendJson(ws, { type: 'error', message: 'Invalid message format.' });
        return;
      }

      const type = typeof msg.type === 'string' ? msg.type : '';

      if (type === 'auth') {
        const token = typeof msg.token === 'string' ? msg.token : '';
        try {
          let dbUser = null;
          const cookieSession = socketCookieSessions.get(ws);
          if (cookieSession) {
            const verifiedSession = await verifySessionId(cookieSession);
            if (verifiedSession) {
              dbUser = verifiedSession.dbUser;
            }
          }

          if (!dbUser && token) {
            const signedUser = verifyAuthToken(token);
            if (signedUser) {
              dbUser = (await findUserById(signedUser.id)) ?? null;
            } else {
              const verifiedBearerSession = await verifySessionId(token);
              if (verifiedBearerSession) {
                dbUser = verifiedBearerSession.dbUser;
              }
            }
          }

          if (!dbUser) {
            sendJson(ws, { type: 'auth:error', message: 'Invalid or expired session.' });
            return;
          }

          socketToMeta.set(ws, {
            userId: dbUser.id,
            username: dbUser.username,
            avatar: dbUser.avatar,
            roomCode: null,
          });
          sendJson(ws, {
            type: 'auth:ok',
            user: { id: dbUser.id, username: dbUser.username, avatar: dbUser.avatar },
          });
        } catch (err) {
          console.error('WebSocket auth error:', err);
          sendJson(ws, { type: 'auth:error', message: 'Unable to verify account right now.' });
        }
        return;
      }

      const meta = socketToMeta.get(ws);
      if (!meta) {
        sendJson(ws, { type: 'error', message: 'Please sign in before using multiplayer.' });
        return;
      }

      if (type === 'room:create' || type === 'room:quick_match') {
        leaveCurrentRoom(ws);
        const carSpec = resolveCarId(msg.carSpec);
        const spec = getCarSpec(carSpec);
        const customization = sanitizeCustomization(
          msg.customization as Partial<CarCustomization> | undefined,
          spec.defaultCustomization
        );
        const upgrades = sanitizeUpgrades(msg.upgrades as Partial<CarUpgrades> | undefined);
        const gameMode = resolveGameMode(msg.gameMode);
        const isPublic = type === 'room:quick_match';

        // For Public Quick Match, try to match into an existing open public lobby with the same mode
        if (isPublic) {
          let openRoom: Room | null = null;
          for (const candidate of rooms.values()) {
            if (
              candidate.isPublic &&
              candidate.status === 'LOBBY' &&
              candidate.gameMode === gameMode &&
              candidate.players.size < MAX_PLAYERS_PER_ROOM
            ) {
              openRoom = candidate;
              break;
            }
          }

          if (openRoom) {
            const laneOffsets = [-0.65, -0.22, 0.22, 0.65];
            const slotIdx = openRoom.players.size % laneOffsets.length;
            const maxArmor = computeRoomArmor(carSpec, upgrades, openRoom.gameMode);
            openRoom.players.set(meta.userId, {
              userId: meta.userId,
              username: meta.username,
              avatar: meta.avatar,
              carSpec,
              customization,
              upgrades,
              ready: true,
              connected: true,
              xOffset: laneOffsets[slotIdx],
              distanceKm: 0,
              speedKmh: 0,
              score: 0,
              armor: maxArmor,
              maxArmor,
              isNitroActive: false,
              nearMissCount: 0,
              takedowns: 0,
              peakSpeedKmh: 0,
              sector: 1,
              finished: false,
              wrecked: false,
            });
            openRoom.sockets.set(meta.userId, ws);
            meta.roomCode = openRoom.code;
            pushFeedItem(openRoom, `@${meta.username} joined Quick Match`, 'emerald', false);
            broadcastRoom(openRoom, { type: 'room:update', room: serializeRoom(openRoom) });
            scheduleQuickMatchAutoStart(openRoom);
            return;
          }
        }

        const code = generateRoomCode();
        const maxArmor = computeRoomArmor(carSpec, upgrades, gameMode);
        const player: RoomPlayerState = {
          userId: meta.userId,
          username: meta.username,
          avatar: meta.avatar,
          carSpec,
          customization,
          upgrades,
          ready: true,
          connected: true,
          xOffset: -0.45,
          distanceKm: 0,
          speedKmh: 0,
          score: 0,
          armor: maxArmor,
          maxArmor,
          isNitroActive: false,
          nearMissCount: 0,
          takedowns: 0,
          peakSpeedKmh: 0,
          sector: 1,
          finished: false,
          wrecked: false,
        };

        const room: Room = {
          code,
          hostUserId: meta.userId,
          status: 'LOBBY',
          gameMode,
          isPublic,
          trackSeed: Math.floor(Math.random() * 1_000_000) + 1,
          countdownValue: 0,
          countdownTimer: null,
          raceTimeoutTimer: null,
          quickMatchTimer: null,
          players: new Map([[meta.userId, player]]),
          sockets: new Map([[meta.userId, ws]]),
          feed: [
            {
              id: `${Date.now()}-init`,
              text: isPublic
                ? `Searching public grid (${gameMode.toUpperCase()})...`
                : `@${meta.username} opened room ${code}`,
              tone: 'slate',
              at: Date.now(),
            },
          ],
          lastLeaderUserId: null,
          createdAt: Date.now(),
        };

        rooms.set(code, room);
        meta.roomCode = code;
        sendJson(ws, { type: 'room:update', room: serializeRoom(room) });
        return;
      }

      if (type === 'room:join') {
        const codeRaw = typeof msg.code === 'string' ? msg.code.trim().toUpperCase() : '';
        if (!codeRaw) {
          sendJson(ws, { type: 'room:error', message: 'Enter a valid room code.' });
          return;
        }
        const room = rooms.get(codeRaw);
        if (!room) {
          sendJson(ws, { type: 'room:error', message: `Room ${codeRaw} was not found.` });
          return;
        }
        if (room.status !== 'LOBBY' && !room.players.has(meta.userId)) {
          sendJson(ws, { type: 'room:error', message: 'That race is already underway.' });
          return;
        }
        if (!room.players.has(meta.userId) && room.players.size >= MAX_PLAYERS_PER_ROOM) {
          sendJson(ws, { type: 'room:error', message: 'Room is full (4/4 players).' });
          return;
        }

        if (meta.roomCode && meta.roomCode !== codeRaw) {
          leaveCurrentRoom(ws);
        }

        const carSpec = resolveCarId(msg.carSpec);
        const spec = getCarSpec(carSpec);
        const customization = sanitizeCustomization(
          msg.customization as Partial<CarCustomization> | undefined,
          spec.defaultCustomization
        );
        const upgrades = sanitizeUpgrades(msg.upgrades as Partial<CarUpgrades> | undefined);
        const maxArmor = computeRoomArmor(carSpec, upgrades, room.gameMode);

        const existing = room.players.get(meta.userId);
        if (existing) {
          existing.connected = true;
          existing.carSpec = carSpec;
          existing.customization = customization;
          existing.upgrades = upgrades;
          existing.maxArmor = maxArmor;
          existing.armor = maxArmor;
        } else {
          const laneOffsets = [-0.65, -0.22, 0.22, 0.65];
          const slotIdx = room.players.size % laneOffsets.length;
          room.players.set(meta.userId, {
            userId: meta.userId,
            username: meta.username,
            avatar: meta.avatar,
            carSpec,
            customization,
            upgrades,
            ready: false,
            connected: true,
            xOffset: laneOffsets[slotIdx],
            distanceKm: 0,
            speedKmh: 0,
            score: 0,
            armor: maxArmor,
            maxArmor,
            isNitroActive: false,
            nearMissCount: 0,
            takedowns: 0,
            peakSpeedKmh: 0,
            sector: 1,
            finished: false,
            wrecked: false,
          });
          pushFeedItem(room, `@${meta.username} joined the grid`, 'emerald', false);
        }

        room.sockets.set(meta.userId, ws);
        meta.roomCode = codeRaw;
        broadcastRoom(room, { type: 'room:update', room: serializeRoom(room) });
        if (room.isPublic) {
          scheduleQuickMatchAutoStart(room);
        }
        return;
      }

      const room = meta.roomCode ? rooms.get(meta.roomCode) : undefined;
      if (!room) {
        sendJson(ws, { type: 'room:error', message: 'You are not in a room.' });
        return;
      }

      if (type === 'room:leave') {
        leaveCurrentRoom(ws);
        sendJson(ws, { type: 'room:left' });
        return;
      }

      if (type === 'room:mode') {
        if (room.hostUserId !== meta.userId || room.status !== 'LOBBY') return;
        const nextMode = resolveGameMode(msg.gameMode);
        if (nextMode !== room.gameMode) {
          room.gameMode = nextMode;
          for (const p of room.players.values()) {
            const nextArmor = computeRoomArmor(p.carSpec, p.upgrades, nextMode);
            p.maxArmor = nextArmor;
            p.armor = nextArmor;
          }
          pushFeedItem(room, `Mode switched to ${nextMode.toUpperCase()}`, 'amber', false);
          broadcastRoom(room, { type: 'room:update', room: serializeRoom(room) });
        }
        return;
      }

      if (type === 'room:car') {
        const player = room.players.get(meta.userId);
        if (player && room.status === 'LOBBY' && typeof msg.carSpec === 'string' && VALID_CAR_IDS.has(msg.carSpec)) {
          const spec = getCarSpec(msg.carSpec);
          player.carSpec = msg.carSpec;
          player.customization = sanitizeCustomization(
            msg.customization as Partial<CarCustomization> | undefined,
            spec.defaultCustomization
          );
          if (msg.upgrades !== undefined) {
            player.upgrades = sanitizeUpgrades(msg.upgrades as Partial<CarUpgrades>);
          }
          const maxArmor = computeRoomArmor(player.carSpec, player.upgrades, room.gameMode);
          player.maxArmor = maxArmor;
          player.armor = maxArmor;
          broadcastRoom(room, { type: 'room:update', room: serializeRoom(room) });
        }
        return;
      }

      if (type === 'room:ready') {
        const player = room.players.get(meta.userId);
        if (player && room.status === 'LOBBY') {
          player.ready = typeof msg.ready === 'boolean' ? msg.ready : !player.ready;
          broadcastRoom(room, { type: 'room:update', room: serializeRoom(room) });
        }
        return;
      }

      if (type === 'room:start') {
        if (room.hostUserId !== meta.userId) {
          sendJson(ws, { type: 'room:error', message: 'Only the host can start the race.' });
          return;
        }
        startRoomCountdown(room);
        return;
      }

      if (type === 'room:rematch') {
        if (room.hostUserId !== meta.userId) return;
        cleanupRoomTimers(room);
        room.status = 'LOBBY';
        for (const p of room.players.values()) {
          p.ready = p.userId === room.hostUserId || room.isPublic;
          p.finished = false;
          p.wrecked = false;
        }
        pushFeedItem(room, 'Returned to lobby for rematch', 'slate', false);
        broadcastRoom(room, { type: 'room:update', room: serializeRoom(room) });
        if (room.isPublic) {
          scheduleQuickMatchAutoStart(room);
        }
        return;
      }

      if (type === 'race:telemetry' && room.status === 'RACING') {
        const player = room.players.get(meta.userId);
        if (!player) return;

        const prevTakedowns = player.takedowns;
        const prevSector = player.sector;
        const wasFinished = player.finished;

        const num = (v: unknown, fallback: number, min: number, max: number) =>
          typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback;

        player.xOffset = num(msg.xOffset, player.xOffset, -1.2, 1.2);
        player.distanceKm = num(msg.distanceKm, player.distanceKm, 0, 5000);
        player.speedKmh = num(msg.speedKmh, player.speedKmh, 0, 2000);
        player.score = num(msg.score, player.score, 0, 50_000_000);
        player.armor = Math.round(num(msg.armor, player.armor, 0, 10));
        player.isNitroActive = Boolean(msg.isNitroActive);
        player.nearMissCount = Math.round(num(msg.nearMissCount, player.nearMissCount, 0, 100_000));
        player.takedowns = Math.round(num(msg.takedowns, player.takedowns, 0, 100_000));
        player.peakSpeedKmh = Math.round(num(msg.peakSpeedKmh, player.peakSpeedKmh, 0, 2000));
        player.sector = Math.round(num(msg.sector, player.sector, 1, 1000));

        if (msg.finished === true) {
          player.finished = true;
          player.wrecked = Boolean(msg.wrecked);
        }

        // Emit live race feed events
        if (player.takedowns > prevTakedowns) {
          pushFeedItem(room, `@${player.username} scored a Takedown!`, 'amber', true);
        }
        if (player.sector > prevSector) {
          pushFeedItem(room, `@${player.username} entered Sector ${player.sector}`, 'slate', true);
        }
        if (!wasFinished && player.finished) {
          pushFeedItem(
            room,
            player.wrecked
              ? `@${player.username} wrecked out!`
              : `@${player.username} finished (${Math.round(player.score).toLocaleString()})`,
            player.wrecked ? 'crimson' : 'emerald',
            true
          );
        }

        // Detect live P1 overtake in multi-player races
        if (room.players.size >= 2) {
          let leader: RoomPlayerState | null = null;
          for (const p of room.players.values()) {
            if (!leader || p.score > leader.score) leader = p;
          }
          if (leader && leader.score > 250 && leader.userId !== room.lastLeaderUserId) {
            if (room.lastLeaderUserId !== null) {
              pushFeedItem(room, `@${leader.username} seized P1 lead!`, 'emerald', true);
            }
            room.lastLeaderUserId = leader.userId;
          }
        }

        broadcastRoom(room, {
          type: 'room:telemetry',
          players: Array.from(room.players.values()),
        });

        if (player.finished) {
          checkAllFinished(room);
        }
      }
    });

    ws.on('close', () => {
      leaveCurrentRoom(ws);
      socketToMeta.delete(ws);
    });
  });
}
