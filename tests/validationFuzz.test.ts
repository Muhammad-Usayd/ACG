import { describe, expect, it } from 'vitest';
import {
  validateGhostReplayConsistency,
  validateRunMetrics,
} from '../server/auth.ts';
import {
  MAX_UPGRADE_STAGE,
  computeUpgradedSpec,
  type CarUpgrades,
  type GhostSample,
  type SoloGameMode,
} from '../src/game/progression.ts';
import { CAR_SPECS, getCarSpec } from '../src/game/vehicles.ts';

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MODES: SoloGameMode[] = ['classic', 'blitz', 'endless', 'hardcore'];

describe('Validation fuzz / property suite', () => {
  it('accepts randomized physically plausible solo & MP runs and rejects adversarial perturbations', () => {
    const rand = createMulberry32(20261229);

    for (let trial = 0; trial < 120; trial++) {
      const car = CAR_SPECS[Math.floor(rand() * CAR_SPECS.length)];
      const mode = MODES[Math.floor(rand() * MODES.length)];
      const isMultiplayer = trial % 4 === 0;
      const upgrades: CarUpgrades = {
        engine: Math.floor(rand() * (MAX_UPGRADE_STAGE + 1)),
        nitro: Math.floor(rand() * (MAX_UPGRADE_STAGE + 1)),
        tires: Math.floor(rand() * (MAX_UPGRADE_STAGE + 1)),
        armor: Math.floor(rand() * (MAX_UPGRADE_STAGE + 1)),
      };

      const spec = computeUpgradedSpec(getCarSpec(car.id), upgrades);
      const modeSpeedFactor = mode === 'blitz' ? 1.15 : 1.0;
      const maxSpeedKmh = Math.floor(spec.maxSpeedKmh * 1.45 * modeSpeedFactor);

      const elapsedMs = 5_000 + Math.floor(rand() * 180_000);
      const elapsedSec = elapsedMs / 1000;
      const avgSpeedRatio = 0.35 + rand() * 0.55;
      const avgSpeedKmh = spec.maxSpeedKmh * avgSpeedRatio;
      const distanceKm = Number(((avgSpeedKmh / 3600) * elapsedSec * 2.1).toFixed(2));
      const peakSpeedKmh = Math.min(maxSpeedKmh, Math.floor(spec.maxSpeedKmh * (0.85 + rand() * 0.35)));
      const sector = Math.max(1, Math.floor(distanceKm / 1.15) + 1);
      const nearMisses = Math.floor(rand() * Math.max(1, elapsedSec * 1.5));
      const takedowns = Math.floor(rand() * Math.max(1, elapsedSec * 0.3));
      const bossesDefeated = isMultiplayer ? 0 : Math.min(Math.floor(sector / 2), Math.floor(rand() * 3));
      const modeMult = mode === 'blitz' ? 1.35 : mode === 'hardcore' ? 1.6 : 1.0;
      const plausibleScore = Math.floor(
        (distanceKm * 500 + nearMisses * 250 + takedowns * 600 + bossesDefeated * 2000) * modeMult
      );

      const baseInput = {
        carSpec: car.id,
        upgrades,
        gameMode: mode,
        isMultiplayer,
        elapsedMs,
        score: plausibleScore,
        distanceKm,
        sector,
        peakSpeedKmh,
        nearMisses,
        takedowns,
        bossesDefeated,
      };

      expect(validateRunMetrics(baseInput).ok).toBe(true);

      const theoreticalPeakUpper =
        (spec.maxSpeedKmh * modeSpeedFactor + Math.max(0, sector - 1) * 10) *
        (1.28 * spec.nitroThrustBonus);
      const maxPlausiblePeakUpper = Math.min(2000, Math.ceil(theoreticalPeakUpper * 1.12 + 20));

      // Adversarial 1: impossible peak speed
      expect(
        validateRunMetrics({ ...baseInput, peakSpeedKmh: maxPlausiblePeakUpper + 120 }).ok
      ).toBe(false);

      // Adversarial 2: impossible distance for elapsedMs
      const maxPlausibleDistanceUpper = (elapsedSec / 3600) * theoreticalPeakUpper * 2.1 * 1.15 + 0.15;
      expect(
        validateRunMetrics({
          ...baseInput,
          distanceKm: Number((maxPlausibleDistanceUpper + 25).toFixed(2)),
        }).ok
      ).toBe(false);

      // Adversarial 3: outrageous score inflation
      expect(
        validateRunMetrics({ ...baseInput, score: plausibleScore + 2_000_000 }).ok
      ).toBe(false);
    }
  });

  it('validates randomized valid ghost trajectories and rejects corrupted ghost samples', () => {
    const rand = createMulberry32(991177);

    for (let trial = 0; trial < 60; trial++) {
      const car = CAR_SPECS[Math.floor(rand() * CAR_SPECS.length)];
      const mode = MODES[Math.floor(rand() * MODES.length)];
      const upgrades: CarUpgrades = {
        engine: Math.floor(rand() * (MAX_UPGRADE_STAGE + 1)),
        nitro: Math.floor(rand() * (MAX_UPGRADE_STAGE + 1)),
        tires: Math.floor(rand() * (MAX_UPGRADE_STAGE + 1)),
        armor: Math.floor(rand() * (MAX_UPGRADE_STAGE + 1)),
      };

      const spec = computeUpgradedSpec(getCarSpec(car.id), upgrades);
      const stepCount = 8 + Math.floor(rand() * 25);
      const stepSec = 0.5 + rand() * 1.5;
      const samples: GhostSample[] = [];
      let t = 0;
      let d = 0;

      for (let i = 0; i < stepCount; i++) {
        samples.push({
          t: Number(t.toFixed(2)),
          d: Number(d.toFixed(3)),
          x: Number((Math.sin(i * 0.6) * 0.7).toFixed(2)),
          n: rand() > 0.7,
        });
        t += stepSec;
        d += ((spec.maxSpeedKmh * (0.5 + rand() * 0.45)) / 3600) * stepSec * 2.1;
      }

      const last = samples[samples.length - 1];
      const finalDistanceKm = Number(last.d.toFixed(2));
      const elapsedMs = Math.ceil((last.t + 0.5) * 1000);
      const sector = Math.max(1, Math.floor(finalDistanceKm / 1.15) + 1);

      const validCheck = validateGhostReplayConsistency({
        ghostSamples: samples,
        carSpec: car.id,
        upgrades,
        gameMode: mode,
        elapsedMs,
        distanceKm: finalDistanceKm,
        sector,
      });
      expect(validCheck.ok).toBe(true);

      // Corrupt middle sample time reversal
      const reversed = samples.map((s) => ({ ...s }));
      const mid = Math.floor(reversed.length / 2);
      reversed[mid].t = Math.max(0, reversed[mid - 1].t - 0.3);
      expect(
        validateGhostReplayConsistency({
          ghostSamples: reversed,
          carSpec: car.id,
          upgrades,
          gameMode: mode,
          elapsedMs,
          distanceKm: finalDistanceKm,
          sector,
        }).ok
      ).toBe(false);

      // Corrupt distance jump beyond physical speed envelope
      const teleported = samples.map((s) => ({ ...s }));
      teleported[mid] = { ...teleported[mid], d: teleported[mid].d + 8.0 };
      for (let k = mid + 1; k < teleported.length; k++) {
        teleported[k] = { ...teleported[k], d: teleported[k].d + 8.0 };
      }
      expect(
        validateGhostReplayConsistency({
          ghostSamples: teleported,
          carSpec: car.id,
          upgrades,
          gameMode: mode,
          elapsedMs,
          distanceKm: Number((finalDistanceKm + 8.0).toFixed(2)),
          sector: Math.max(1, Math.floor((finalDistanceKm + 8.0) / 1.15) + 1),
        }).ok
      ).toBe(false);
    }
  });
});
