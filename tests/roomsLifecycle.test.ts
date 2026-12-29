import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

let tempDir = '';
let server: http.Server;
let wsUrl = '';
let originUrl = '';
let db: typeof import('../server/db.ts');
let rooms: typeof import('../server/rooms.ts');
let auth: typeof import('../server/auth.ts');

function createWsClient(url: string, origin: string) {
  const messages: Array<Record<string, unknown>> = [];
  const waiters: Array<(msg: Record<string, unknown>) => boolean> = [];

  const ws = new WebSocket(url, { headers: { Origin: origin } });
  ws.on('message', (data) => {
    const parsed = JSON.parse(String(data)) as Record<string, unknown>;
    for (let i = 0; i < waiters.length; i++) {
      if (waiters[i](parsed)) {
        waiters.splice(i, 1);
        return;
      }
    }
    messages.push(parsed);
  });

  const openPromise = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', (err) => reject(err));
  });

  const waitForType = (type: string, timeoutMs = 8_000): Promise<Record<string, unknown>> => {
    const existingIdx = messages.findIndex((m) => m.type === type);
    if (existingIdx !== -1) {
      return Promise.resolve(messages.splice(existingIdx, 1)[0]);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(check);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WS message "${type}"`));
      }, timeoutMs);
      const check = (msg: Record<string, unknown>) => {
        if (msg.type === type) {
          clearTimeout(timer);
          resolve(msg);
          return true;
        }
        return false;
      };
      waiters.push(check);
    });
  };

  return {
    ws,
    openPromise,
    waitForType,
    send: (payload: unknown) => ws.send(JSON.stringify(payload)),
  };
}

describe('Multiplayer WebSocket room lifecycle', () => {
  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'redline-runner-ws-'));
    process.env.REDLINE_DB_PATH = path.join(tempDir, 'ws.db');
    delete process.env.TURSO_DATABASE_URL;
    delete process.env.TURSO_AUTH_TOKEN;

    vi.resetModules();
    db = await import('../server/db.ts');
    auth = await import('../server/auth.ts');
    rooms = await import('../server/rooms.ts');
    await db.initDb();

    server = http.createServer();
    rooms.attachMultiplayerWebSocket(server);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind WS test server');
    }
    wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
    originUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    rooms?.closeMultiplayerWebSocket();
    await new Promise<void>((resolve) => {
      if (!server) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });
    db?.stopMaintenancePruning();
    try {
      db?.getDbClient().close();
    } catch {
      // ignore close errors
    }
    delete process.env.REDLINE_DB_PATH;
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('runs full room lifecycle (create -> join -> ready -> start -> clamp spoofed score -> finish -> verify)', async () => {
    const u1 = await db.createUser('HostRacer', 'hostracer', 'salt:hash');
    const u2 = await db.createUser('GuestRacer', 'guestracer', 'salt:hash');

    const t1 = auth.signAuthToken({ id: u1.id, username: u1.username, tokenVersion: u1.token_version });
    const t2 = auth.signAuthToken({ id: u2.id, username: u2.username, tokenVersion: u2.token_version });

    const c1 = createWsClient(wsUrl, originUrl);
    const c2 = createWsClient(wsUrl, originUrl);

    try {
      await Promise.all([c1.openPromise, c2.openPromise]);

      c1.send({ type: 'auth', token: t1 });
      c2.send({ type: 'auth', token: t2 });
      await Promise.all([c1.waitForType('auth:ok'), c2.waitForType('auth:ok')]);

      c1.send({ type: 'room:create', carSpec: 'apex', gameMode: 'classic' });
      const created = await c1.waitForType('room:update');
      const roomCode = (created.room as { code: string }).code;
      expect(roomCode).toMatch(/^[A-Z0-9]{4,}$/);

      c2.send({ type: 'room:join', code: roomCode, carSpec: 'apex' });
      await Promise.all([c1.waitForType('room:update'), c2.waitForType('room:update')]);

      c2.send({ type: 'room:ready' });
      await Promise.all([c1.waitForType('room:update'), c2.waitForType('room:update')]);

      c1.send({ type: 'room:start' });
      const [start1, start2] = await Promise.all([
        c1.waitForType('room:race_start', 8_000),
        c2.waitForType('room:race_start', 8_000),
      ]);

      const token1 = start1.runToken as string;
      const matchId = start1.matchId as string;
      expect(typeof token1).toBe('string');
      expect(typeof (start2.runToken as string)).toBe('string');
      expect(matchId).toBeTruthy();

      // Wait past MIN_RUN_DURATION_MS so finish telemetry and run tokens pass age validation
      await new Promise((r) => setTimeout(r, 1700));

      const verified1 = auth.verifyRunToken(token1, u1.id);
      expect(verified1.ok).toBe(true);
      if (verified1.ok) {
        expect(verified1.payload.mp).toBe(true);
        expect(verified1.payload.room).toBe(roomCode);
        expect(verified1.payload.matchId).toBe(matchId);
        expect(verified1.payload.up).toEqual([0, 0, 0, 0]);
      }

      // Player 1 finishes legitimately; Player 2 submits an inflated score that must be clamped server-side
      c1.send({
        type: 'race:telemetry',
        distanceKm: 0.14,
        speedKmh: 220,
        score: 900,
        armor: 3,
        nearMissCount: 1,
        takedowns: 0,
        peakSpeedKmh: 225,
        sector: 1,
        finished: true,
        wrecked: false,
      });

      c2.send({
        type: 'race:telemetry',
        distanceKm: 0.14,
        speedKmh: 220,
        score: 9_999_999,
        armor: 0,
        nearMissCount: 1,
        takedowns: 0,
        peakSpeedKmh: 225,
        sector: 1,
        finished: true,
        wrecked: true,
      });

      const finishedMsg = await c1.waitForType('room:finished', 6_000);
      const standings = finishedMsg.standings as Array<{
        userId: number;
        score: number;
        rank: number;
      }>;
      expect(standings).toHaveLength(2);
      const p2Standing = standings.find((s) => s.userId === u2.id);
      expect(p2Standing).toBeDefined();
      expect(p2Standing!.score).toBeLessThan(100_000);

      const mpVerify = await rooms.verifyMultiplayerRun({
        userId: u1.id,
        roomCode,
        matchId,
        carSpec: 'apex',
        gameMode: 'classic',
        startedAt: verified1.ok ? verified1.payload.iat : Date.now() - 2_000,
        score: 900,
        distanceKm: 0.14,
        sector: 1,
        peakSpeedKmh: 225,
        nearMisses: 1,
        takedowns: 0,
      });
      expect(mpVerify.ok).toBe(true);
    } finally {
      c1.ws.close();
      c2.ws.close();
    }
  }, 15_000);
});
