import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  signRunToken,
  verifyRunToken,
  validatePassword,
  validateRunMetrics,
  validateGhostReplayConsistency,
} from '../server/auth.ts';
import { getPasswordStrength } from '../src/components/PasswordInputWithStrength.tsx';
import {
  DEFAULT_CAR_UPGRADES,
  MAX_GHOST_SAMPLES,
  computeUpgradedSpec,
  finalizeGhostSamples,
  getHardcoreAwareMaxArmor,
  recordGhostSample,
  type GhostSample,
  type SoloGameMode,
} from '../src/game/progression.ts';
import { buildRaceStartPayload } from '../server/rooms.ts';
import { getCarSpec } from '../src/game/vehicles.ts';

describe('Run token & validation logic', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('signRunToken / verifyRunToken round-trip preserves matchId and emits string runToken', () => {
    const matchId = 'match_test_abc123';
    const baseTime = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);

    const issued = signRunToken({
      userId: 42,
      carSpec: 'apex',
      gameMode: 'classic',
      isMultiplayer: true,
      roomCode: 'ABCD',
      matchId,
    });

    expect(typeof issued.runToken).toBe('string');
    expect(issued.runToken.length).toBeGreaterThan(10);

    const msg = buildRaceStartPayload({} as Parameters<typeof buildRaceStartPayload>[0], matchId, issued);
    expect(typeof msg.runToken).toBe('string');
    expect(msg.runToken).toBe(issued.runToken);
    expect(msg.matchId).toBe(matchId);

    const tooFast = verifyRunToken(msg.runToken, 42);
    expect(tooFast.ok).toBe(false);

    vi.setSystemTime(baseTime + 5_000);
    const verified = verifyRunToken(msg.runToken, 42);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.payload.mp).toBe(true);
      expect(verified.payload.matchId).toBe(matchId);
      expect(verified.payload.room).toBe('ABCD');
      expect(verified.payload.car).toBe('apex');
      expect(verified.payload.mode).toBe('classic');
    }

    const wrongUser = verifyRunToken(msg.runToken, 99);
    expect(wrongUser.ok).toBe(false);

    const tampered = verifyRunToken(`${msg.runToken}x`, 42);
    expect(tampered.ok).toBe(false);
  });

  it('solo signRunToken returns nonce, startedAt, and expiresAt for active run tracking', () => {
    const baseTime = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);

    const issued = signRunToken({
      userId: 7,
      carSpec: 'apex',
      gameMode: 'classic',
      isMultiplayer: false,
    });

    expect(typeof issued.nonce).toBe('string');
    expect(issued.nonce.length).toBeGreaterThanOrEqual(16);
    expect(issued.expiresAt).toBeGreaterThan(issued.startedAt);

    vi.setSystemTime(issued.startedAt + 2_500);
    const verified = verifyRunToken(issued.runToken, 7);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.payload.nonce).toBe(issued.nonce);
      expect(verified.payload.mp).toBe(false);
    }
  });

  it('rejects missing, malformed, and expired run tokens', () => {
    expect(verifyRunToken(null, 1).ok).toBe(false);
    expect(verifyRunToken('short', 1).ok).toBe(false);
    expect(verifyRunToken('not.a.valid.token.format', 1).ok).toBe(false);

    const baseTime = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);
    const issued = signRunToken({
      userId: 12,
      carSpec: 'apex',
      gameMode: 'blitz',
      isMultiplayer: false,
    });

    vi.setSystemTime(issued.expiresAt + 60_000);
    expect(verifyRunToken(issued.runToken, 12).ok).toBe(false);
  });

  it('validateRunMetrics accepts max x8-combo takedown & boss payouts and rejects inflated scores', () => {
    const modes: { mode: SoloGameMode; mult: number }[] = [
      { mode: 'classic', mult: 1.0 },
      { mode: 'blitz', mult: 1.35 },
      { mode: 'hardcore', mult: 1.6 },
    ];

    for (const { mode, mult } of modes) {
      const elapsedMs = 120_000;
      const distanceKm = 5.0;
      const takedowns = 6;
      const bossesDefeated = 2;
      const maxEventPoints = Math.floor((takedowns * 4000 + bossesDefeated * 18400) * mult);

      const okResult = validateRunMetrics({
        carSpec: 'apex',
        upgrades: DEFAULT_CAR_UPGRADES,
        gameMode: mode,
        isMultiplayer: false,
        elapsedMs,
        score: maxEventPoints,
        distanceKm,
        sector: 5,
        peakSpeedKmh: 280,
        nearMisses: 0,
        takedowns,
        bossesDefeated,
      });
      expect(okResult.ok).toBe(true);

      const inflated = validateRunMetrics({
        carSpec: 'apex',
        upgrades: DEFAULT_CAR_UPGRADES,
        gameMode: mode,
        isMultiplayer: false,
        elapsedMs,
        score: maxEventPoints + 500_000,
        distanceKm,
        sector: 5,
        peakSpeedKmh: 280,
        nearMisses: 0,
        takedowns,
        bossesDefeated,
      });
      expect(inflated.ok).toBe(false);
    }
  });

  it('validateRunMetrics rejects implausible speed, distance, bosses, and multiplayer boss kills', () => {
    const base = {
      carSpec: 'apex',
      upgrades: DEFAULT_CAR_UPGRADES,
      gameMode: 'classic' as SoloGameMode,
      isMultiplayer: false,
      elapsedMs: 60_000,
      score: 15_000,
      distanceKm: 2.5,
      sector: 3,
      peakSpeedKmh: 260,
      nearMisses: 5,
      takedowns: 2,
      bossesDefeated: 1,
    };

    expect(validateRunMetrics(base).ok).toBe(true);
    expect(validateRunMetrics({ ...base, peakSpeedKmh: 1200 }).ok).toBe(false);
    expect(validateRunMetrics({ ...base, distanceKm: 50 }).ok).toBe(false);
    expect(validateRunMetrics({ ...base, bossesDefeated: 5 }).ok).toBe(false);
    expect(validateRunMetrics({ ...base, isMultiplayer: true, bossesDefeated: 1 }).ok).toBe(false);
    expect(validateRunMetrics({ ...base, nearMisses: 5000 }).ok).toBe(false);
    expect(validateRunMetrics({ ...base, takedowns: 500 }).ok).toBe(false);
  });

  it('dynamic ghost downsampling covers 15-minute Endless run within 720 samples and passes validation', () => {
    const spec = computeUpgradedSpec(getCarSpec('apex'), DEFAULT_CAR_UPGRADES);
    const speedKmh = spec.maxSpeedKmh * 0.85;
    const totalSec = 15 * 60;
    const dt = 1 / 60;
    const samples: GhostSample[] = [{ t: 0, d: 0, x: 0 }];
    let intervalSec = 0.25;
    let timer = 0;
    let elapsed = 0;
    let distanceKm = 0;

    while (elapsed < totalSec) {
      elapsed += dt;
      distanceKm += (speedKmh / 3600) * dt * 2.1;
      timer += dt;
      if (timer >= intervalSec) {
        timer = 0;
        const res = recordGhostSample(
          samples,
          {
            t: elapsed,
            d: distanceKm,
            x: Math.sin(elapsed * 0.4) * 0.6,
            n: false,
          },
          intervalSec,
          MAX_GHOST_SAMPLES
        );
        intervalSec = res.intervalSec;
      }
    }

    finalizeGhostSamples(
      samples,
      { t: elapsed, d: distanceKm, x: 0.1, n: false },
      MAX_GHOST_SAMPLES
    );

    expect(samples.length).toBeLessThanOrEqual(MAX_GHOST_SAMPLES);
    expect(samples.length).toBeGreaterThan(100);

    for (let i = 1; i < samples.length; i++) {
      expect(samples[i].t).toBeGreaterThanOrEqual(samples[i - 1].t);
      expect(samples[i].d).toBeGreaterThanOrEqual(samples[i - 1].d);
    }

    const finalDistanceKm = Number(distanceKm.toFixed(2));
    const last = samples[samples.length - 1];
    expect(Math.abs(last.d - finalDistanceKm)).toBeLessThanOrEqual(0.15);

    const sector = Math.floor(distanceKm / 1.15) + 1;
    const check = validateGhostReplayConsistency({
      ghostSamples: samples,
      carSpec: 'apex',
      upgrades: DEFAULT_CAR_UPGRADES,
      gameMode: 'endless',
      elapsedMs: Math.ceil(elapsed * 1000),
      distanceKm: finalDistanceKm,
      sector,
    });
    expect(check.ok).toBe(true);
  });

  it('validateGhostReplayConsistency accepts short 2s run and rejects tampering', () => {
    const shortSamples: GhostSample[] = [
      { t: 0, d: 0, x: 0 },
      { t: 0.5, d: 0.04, x: 0.1 },
      { t: 1.0, d: 0.08, x: -0.1 },
      { t: 1.5, d: 0.12, x: 0.0 },
      { t: 2.0, d: 0.16, x: 0.05 },
    ];
    const shortOk = validateGhostReplayConsistency({
      ghostSamples: shortSamples,
      carSpec: 'apex',
      upgrades: DEFAULT_CAR_UPGRADES,
      gameMode: 'classic',
      elapsedMs: 2500,
      distanceKm: 0.16,
      sector: 1,
    });
    expect(shortOk.ok).toBe(true);

    const tamperedDistance: GhostSample[] = [
      { t: 0, d: 0, x: 0 },
      { t: 0.5, d: 0.04, x: 0 },
      { t: 1.0, d: 2.5, x: 0 },
      { t: 1.5, d: 2.54, x: 0 },
    ];
    expect(
      validateGhostReplayConsistency({
        ghostSamples: tamperedDistance,
        carSpec: 'apex',
        upgrades: DEFAULT_CAR_UPGRADES,
        gameMode: 'classic',
        elapsedMs: 20_000,
        distanceKm: 2.54,
        sector: 3,
      }).ok
    ).toBe(false);

    const nonMonotonicTime: GhostSample[] = [
      { t: 0, d: 0, x: 0 },
      { t: 1.2, d: 0.04, x: 0 },
      { t: 0.8, d: 0.08, x: 0 },
    ];
    expect(
      validateGhostReplayConsistency({
        ghostSamples: nonMonotonicTime,
        carSpec: 'apex',
        upgrades: DEFAULT_CAR_UPGRADES,
        gameMode: 'classic',
        elapsedMs: 3000,
        distanceKm: 0.08,
        sector: 1,
      }).ok
    ).toBe(false);

    const mismatchedEnd: GhostSample[] = [
      { t: 0, d: 0, x: 0 },
      { t: 0.5, d: 0.04, x: 0 },
      { t: 1.0, d: 0.08, x: 0 },
    ];
    expect(
      validateGhostReplayConsistency({
        ghostSamples: mismatchedEnd,
        carSpec: 'apex',
        upgrades: DEFAULT_CAR_UPGRADES,
        gameMode: 'classic',
        elapsedMs: 3000,
        distanceKm: 1.5,
        sector: 2,
      }).ok
    ).toBe(false);
  });

  it('Hardcore mode caps effective armor pickup threshold at 1', () => {
    for (const baseMax of [2, 3, 4, 5]) {
      expect(getHardcoreAwareMaxArmor(baseMax, 'hardcore')).toBe(1);
      expect(getHardcoreAwareMaxArmor(baseMax, 'classic')).toBe(baseMax);
      expect(getHardcoreAwareMaxArmor(baseMax, 'blitz')).toBe(baseMax);
      expect(getHardcoreAwareMaxArmor(baseMax, 'endless')).toBe(baseMax);
    }
  });

  it('validatePassword enforces 8–72 char policy and rejects common 8-char weak passwords', () => {
    const shortRes = validatePassword('Abc1234', 'set');
    expect(shortRes.ok).toBe(false);
    if (!shortRes.ok) {
      expect(shortRes.error).toBe('Password must be between 8 and 72 characters.');
    }

    expect(validatePassword('Abcdef1!', 'set').ok).toBe(true);
    expect(validatePassword('12345678', 'set').ok).toBe(false);
    expect(validatePassword('password', 'set').ok).toBe(false);
    expect(validatePassword('redline1', 'set').ok).toBe(false);
    expect(validatePassword('aaaaaaaa', 'set').ok).toBe(false);
    expect(validatePassword('123456', 'login').ok).toBe(true);

    expect(getPasswordStrength('aaaaaaaa').score).toBe(1);
    expect(getPasswordStrength('abcdefgh').label).toBe('Weak');
    expect(getPasswordStrength('Abcdef12').label).toBe('Good');
    expect(getPasswordStrength('Abcdef123456!').label).toBe('Strong');
  });
});
