import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let tempDir = '';
let server: http.Server;
let baseUrl = '';
let db: typeof import('../server/db.ts');

const CSRF_HEADERS = {
  'Content-Type': 'application/json',
  'X-Requested-With': 'RedlineRunner',
};

describe('Runs pipeline integration (register -> start -> settle -> leaderboard -> ghost)', () => {
  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'redline-runner-pipeline-'));
    process.env.REDLINE_DB_PATH = path.join(tempDir, 'pipeline.db');
    delete process.env.TURSO_DATABASE_URL;
    delete process.env.TURSO_AUTH_TOKEN;

    vi.resetModules();
    db = await import('../server/db.ts');
    await db.initDb();

    const { buildAllowedOrigins } = await import('../server/auth.ts');
    const { requestIdMiddleware } = await import('../server/logger.ts');
    const { createCsrfMiddleware } = await import('../server/middleware.ts');
    const { createAuthRouter } = await import('../server/routes/auth.ts');
    const { createGarageRouter } = await import('../server/routes/garage.ts');
    const { createRunsRouter } = await import('../server/routes/runs.ts');

    const app = express();
    app.use(requestIdMiddleware);
    app.use('/api', createCsrfMiddleware(buildAllowedOrigins()));
    app.use(express.json({ limit: '256kb' }));
    app.use('/api', createAuthRouter());
    app.use('/api', createGarageRouter());
    app.use('/api', createRunsRouter());

    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind test HTTP server');
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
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

  it('completes full solo flow and enforces canonical token/upgrade/idempotency codes', async () => {
    // 1. Register user
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: CSRF_HEADERS,
      body: JSON.stringify({
        username: 'PipeDriver1',
        password: 'StrongPassword#2026',
      }),
    });
    expect(regRes.status).toBe(201);
    expect(regRes.headers.get('x-request-id')).toBeTruthy();
    const regBody = (await regRes.json()) as { token: string; user: { id: number } };
    const authToken = regBody.token;
    expect(authToken).toBeTruthy();

    const authHeaders = {
      ...CSRF_HEADERS,
      Authorization: `Bearer ${authToken}`,
    };

    // 2. Start Run A, then replace it with Run B
    const startA = await fetch(`${baseUrl}/api/runs/start`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ carSpec: 'apex', gameMode: 'classic' }),
    });
    expect(startA.status).toBe(201);
    const { runToken: tokenA } = (await startA.json()) as { runToken: string };

    const startB = await fetch(`${baseUrl}/api/runs/start`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ carSpec: 'apex', gameMode: 'classic' }),
    });
    expect(startB.status).toBe(201);
    const { runToken: tokenB } = (await startB.json()) as { runToken: string };

    // Wait slightly past MIN_RUN_DURATION_MS (1500ms) so tokens pass minimum race age
    await new Promise((r) => setTimeout(r, 1650));

    // 3. Settling superseded Run A yields 409 RUN_TOKEN_REPLACED
    const settleA = await fetch(`${baseUrl}/api/runs/settle`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        runToken: tokenA,
        carSpec: 'apex',
        gameMode: 'classic',
        score: 1200,
        distanceKm: 0.14,
        sector: 1,
        peakSpeedKmh: 210,
        nearMisses: 2,
        takedowns: 0,
        bossesDefeated: 0,
        isMultiplayer: false,
      }),
    });
    expect(settleA.status).toBe(409);
    expect((await settleA.json()) as { code?: string }).toMatchObject({
      code: 'RUN_TOKEN_REPLACED',
    });

    // 4. Settle valid Run B, verify replay and payload mismatch behavior
    const validSettlePayload = {
      runToken: tokenB,
      carSpec: 'apex',
      gameMode: 'classic',
      score: 2500,
      distanceKm: 0.15,
      sector: 1,
      peakSpeedKmh: 225,
      nearMisses: 3,
      takedowns: 1,
      bossesDefeated: 0,
      isMultiplayer: false,
    };

    const settleB = await fetch(`${baseUrl}/api/runs/settle`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify(validSettlePayload),
    });
    expect(settleB.status).toBe(200);
    const settleData = (await settleB.json()) as {
      totalCreditsEarned: number;
      stats: { credits: number; totalRuns: number };
    };
    expect(settleData.totalCreditsEarned).toBeGreaterThan(0);
    expect(settleData.stats.totalRuns).toBe(1);

    const replaySame = await fetch(`${baseUrl}/api/runs/settle`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify(validSettlePayload),
    });
    expect(replaySame.status).toBe(409);
    expect((await replaySame.json()) as { code?: string }).toMatchObject({
      code: 'ALREADY_SETTLED',
    });

    const replayTampered = await fetch(`${baseUrl}/api/runs/settle`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ ...validSettlePayload, score: 3500 }),
    });
    expect(replayTampered.status).toBe(409);
    expect((await replayTampered.json()) as { code?: string }).toMatchObject({
      code: 'TELEMETRY_BOUNDS',
    });

    // 5. Submit Run B score + ghost replay to leaderboard
    const boardPost = await fetch(`${baseUrl}/api/leaderboard`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        runToken: tokenB,
        carSpec: 'apex',
        score: 2500,
        distanceKm: 0.15,
        sector: 1,
        peakSpeedKmh: 225,
        nearMisses: 3,
        takedowns: 1,
        bossesDefeated: 0,
        mode: 'solo',
        gameMode: 'classic',
        ghostSamples: [
          { t: 0, d: 0, x: 0 },
          { t: 0.5, d: 0.04, x: 0.15 },
          { t: 1.0, d: 0.09, x: -0.1 },
          { t: 1.5, d: 0.15, x: 0.05, n: true },
        ],
      }),
    });
    expect(boardPost.status).toBe(201);

    const boardGet = await fetch(`${baseUrl}/api/leaderboard?car=apex&mode=classic`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    expect(boardGet.status).toBe(200);
    const boardJson = (await boardGet.json()) as {
      entries: Array<{ username: string; score: number }>;
      myEntry: { rank: number; score: number } | null;
    };
    expect(boardJson.entries[0]?.username).toBe('PipeDriver1');
    expect(boardJson.myEntry?.score).toBe(2500);

    const ghostGet = await fetch(`${baseUrl}/api/ghost?mode=classic&car=apex`);
    expect(ghostGet.status).toBe(200);
    const ghostJson = (await ghostGet.json()) as {
      ghost: { username: string; samples: unknown[] } | null;
    };
    expect(ghostJson.ghost?.username).toBe('PipeDriver1');
    expect(ghostJson.ghost?.samples.length).toBe(4);

    // 6. Upgrade mismatch check: give player credits, start Run C, upgrade engine mid-run, fail settle with UPGRADES_MISMATCH
    await db.getDbClient().execute({
      sql: 'UPDATE users SET credits = 1000 WHERE id = ?',
      args: [regBody.user.id],
    });

    const startC = await fetch(`${baseUrl}/api/runs/start`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ carSpec: 'apex', gameMode: 'classic' }),
    });
    expect(startC.status).toBe(201);
    const { runToken: tokenC } = (await startC.json()) as { runToken: string };

    const upgradeRes = await fetch(`${baseUrl}/api/garage/upgrade`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ carSpec: 'apex', upgradeKey: 'engine' }),
    });
    expect(upgradeRes.status).toBe(200);

    await new Promise((r) => setTimeout(r, 1650));

    const settleC = await fetch(`${baseUrl}/api/runs/settle`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        runToken: tokenC,
        carSpec: 'apex',
        gameMode: 'classic',
        score: 2100,
        distanceKm: 0.14,
        sector: 1,
        peakSpeedKmh: 215,
        nearMisses: 1,
        takedowns: 0,
        bossesDefeated: 0,
        isMultiplayer: false,
      }),
    });
    expect(settleC.status).toBe(409);
    expect((await settleC.json()) as { code?: string }).toMatchObject({
      code: 'UPGRADES_MISMATCH',
    });
  }, 15_000);
});
