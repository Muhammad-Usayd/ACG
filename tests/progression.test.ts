import { describe, expect, it } from 'vitest';
import {
  CAREER_RANKS,
  EMPTY_MODE_BEST_SCORES,
  GRANDMASTER_MODE_TARGETS,
  GRANDMASTER_RANK,
  MISSION_CATALOG,
  UPGRADE_COSTS,
  computeRunRewards,
  computeUpgradedSpec,
  getCareerRankInfo,
  getDailyPeriodKey,
  getNextUpgradeCost,
  getWeeklyPeriodKey,
  hasMetGrandmasterScore,
  isGrandmasterEligible,
  sanitizeGarageState,
} from '../src/game/progression.ts';
import { CAR_SPECS, STARTER_CAR_IDS, getCarSpec } from '../src/game/vehicles.ts';
import {
  buildGuestMissionsView,
  settleGuestRunState,
  type GuestCareerState,
} from '../src/hooks/useAuthAndGarage.ts';

describe('Progression & garage calculations', () => {
  it('computeUpgradedSpec scales engine, nitro, tires, and armor stages accurately', () => {
    const base = getCarSpec('apex');
    const upgraded = computeUpgradedSpec(base, {
      engine: 3,
      nitro: 2,
      tires: 1,
      armor: 3,
    });

    expect(upgraded.maxSpeedKmh).toBe(base.maxSpeedKmh + 30);
    expect(upgraded.cruiseSpeedKmh).toBe(base.cruiseSpeedKmh + 15);
    expect(upgraded.maxArmor).toBe(base.maxArmor + 2);
    expect(upgraded.extraInvulnSec).toBe(0.35);
    expect(upgraded.nitroThrustBonus).toBeCloseTo(1.07, 5);
    expect(upgraded.nitroDrainRate).toBeLessThan(base.nitroDrainRate);
    expect(upgraded.handling).toBeGreaterThan(base.handling);
  });

  it('getNextUpgradeCost returns expected stage costs and null at Stage 3 max', () => {
    expect(getNextUpgradeCost(0)).toBe(UPGRADE_COSTS[1]);
    expect(getNextUpgradeCost(1)).toBe(UPGRADE_COSTS[2]);
    expect(getNextUpgradeCost(2)).toBe(UPGRADE_COSTS[3]);
    expect(getNextUpgradeCost(3)).toBeNull();
    expect(getNextUpgradeCost(-1)).toBeNull();
  });

  it('computeRunRewards enforces floor/caps and applies multiplayer 20% bonus', () => {
    const tiny = computeRunRewards({
      score: 10,
      distanceKm: 0.1,
      nearMisses: 0,
      takedowns: 0,
      bossesDefeated: 0,
      isMultiplayer: false,
    });
    expect(tiny.raceCredits).toBe(30);
    expect(tiny.xpEarned).toBe(40);

    const solo = computeRunRewards({
      score: 21_000,
      distanceKm: 4.5,
      nearMisses: 10,
      takedowns: 3,
      bossesDefeated: 1,
      isMultiplayer: false,
    });
    const multi = computeRunRewards({
      score: 21_000,
      distanceKm: 4.5,
      nearMisses: 10,
      takedowns: 3,
      bossesDefeated: 1,
      isMultiplayer: true,
    });
    expect(multi.raceCredits).toBeGreaterThan(solo.raceCredits);
    expect(multi.xpEarned).toBeGreaterThan(solo.xpEarned);

    const capped = computeRunRewards({
      score: 5_000_000,
      distanceKm: 500,
      nearMisses: 400,
      takedowns: 200,
      bossesDefeated: 50,
      isMultiplayer: true,
    });
    expect(capped.raceCredits).toBe(6000);
    expect(capped.xpEarned).toBe(12000);
  });

  it('sanitizeGarageState always preserves starter cars and resets locked selections', () => {
    const sanitized = sanitizeGarageState({
      selectedCar: 'phantom',
      unlockedCars: ['invalid_car'],
      upgrades: {
        apex: { engine: 99, nitro: -3, tires: 2, armor: 1 },
        unknown: { engine: 3, nitro: 3, tires: 3, armor: 3 },
      },
    });

    for (const starter of STARTER_CAR_IDS) {
      expect(sanitized.unlockedCars).toContain(starter);
    }
    expect(sanitized.unlockedCars).not.toContain('invalid_car');
    expect(sanitized.selectedCar).toBe('apex');
    expect(sanitized.upgrades.apex).toEqual({
      engine: 3,
      nitro: 0,
      tires: 2,
      armor: 1,
    });
    expect(sanitized.upgrades.unknown).toBeUndefined();
  });

  it('career rank and Grandmaster eligibility calculate correctly', () => {
    expect(getCareerRankInfo(0).current.id).toBe(CAREER_RANKS[0].id);
    expect(getCareerRankInfo(50_000).current.id).toBe(CAREER_RANKS[CAREER_RANKS.length - 1].id);
    expect(getCareerRankInfo(100, true).current.id).toBe(GRANDMASTER_RANK.id);

    expect(hasMetGrandmasterScore(EMPTY_MODE_BEST_SCORES)).toBe(false);
    expect(hasMetGrandmasterScore({ classic: GRANDMASTER_MODE_TARGETS.classic })).toBe(true);

    expect(
      isGrandmasterEligible({
        unlockedCount: CAR_SPECS.length - 1,
        totalCars: CAR_SPECS.length,
        modeBestScores: { classic: GRANDMASTER_MODE_TARGETS.classic },
      })
    ).toBe(false);

    expect(
      isGrandmasterEligible({
        unlockedCount: CAR_SPECS.length,
        totalCars: CAR_SPECS.length,
        modeBestScores: { hardcore: GRANDMASTER_MODE_TARGETS.hardcore },
      })
    ).toBe(true);
  });

  it('settleGuestRunState updates stats, mode bests, and mission completion payouts', () => {
    const initial: GuestCareerState = {
      stats: {
        credits: 100,
        careerXp: 0,
        totalDistanceKm: 0,
        totalTakedowns: 0,
        totalNearMisses: 0,
        totalBosses: 0,
        totalRuns: 0,
        bestScore: 0,
      },
      missions: {},
      modeBestScores: { ...EMPTY_MODE_BEST_SCORES },
    };

    const dailyNearMissTarget =
      MISSION_CATALOG.find((m) => m.id === 'daily_near_misses')?.target ?? 15;
    const dailyNearMissReward =
      MISSION_CATALOG.find((m) => m.id === 'daily_near_misses')?.rewardCredits ?? 320;

    const first = settleGuestRunState(initial, {
      score: 18_500,
      distanceKm: 4.2,
      sector: 4,
      peakSpeedKmh: 265,
      nearMissCount: dailyNearMissTarget,
      takedowns: 2,
      bossesDefeated: 1,
      wrecked: true,
      customization: getCarSpec('apex').defaultCustomization,
      ghostSamples: [],
      carSpec: 'apex',
      isMultiplayer: false,
      gameMode: 'classic',
    });

    expect(first.settlement.missionCredits).toBeGreaterThanOrEqual(dailyNearMissReward);
    expect(first.settlement.completedMissions).toContain('Close Shave');
    expect(first.next.stats.totalRuns).toBe(1);
    expect(first.next.stats.bestScore).toBe(18_500);
    expect(first.next.modeBestScores?.classic).toBe(18_500);

    const view = buildGuestMissionsView(first.next.missions);
    const closeShave = view.find((m) => m.id === 'daily_near_misses');
    expect(closeShave?.completed).toBe(true);
    expect(closeShave?.periodKey).toBe(getDailyPeriodKey());

    const weeklyRuns = view.find((m) => m.id === 'weekly_runs');
    expect(weeklyRuns?.progress).toBe(1);
    expect(weeklyRuns?.periodKey).toBe(getWeeklyPeriodKey());

    // Repeating same day should not re-award already claimed daily mission
    const second = settleGuestRunState(first.next, {
      score: 9_000,
      distanceKm: 1.5,
      sector: 2,
      peakSpeedKmh: 230,
      nearMissCount: 5,
      takedowns: 0,
      bossesDefeated: 0,
      wrecked: true,
      customization: getCarSpec('apex').defaultCustomization,
      ghostSamples: [],
      carSpec: 'apex',
      isMultiplayer: true,
      gameMode: 'blitz',
    });
    expect(second.settlement.completedMissions).not.toContain('Close Shave');
    expect(second.next.modeBestScores?.blitz).toBe(0);
  });
});
