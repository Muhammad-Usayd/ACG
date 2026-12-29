import {
  CAR_SPECS,
  CarCustomization,
  CarSpec,
  CarSpecId,
  STARTER_CAR_IDS,
  VALID_CAR_IDS,
  getCarSpec,
  sanitizeCustomization,
} from './vehicles.ts';

export type SoloGameMode = 'classic' | 'blitz' | 'endless' | 'hardcore';

export const VALID_GAME_MODES = new Set<SoloGameMode>(['classic', 'blitz', 'endless', 'hardcore']);

export type UpgradeKey = 'engine' | 'nitro' | 'tires' | 'armor';

export interface CarUpgrades {
  engine: number; // 0..3
  nitro: number; // 0..3
  tires: number; // 0..3
  armor: number; // 0..3
}

export const DEFAULT_CAR_UPGRADES: CarUpgrades = {
  engine: 0,
  nitro: 0,
  tires: 0,
  armor: 0,
};

export const UPGRADE_COSTS = [0, 350, 750, 1400] as const;
export const MAX_UPGRADE_STAGE = 3;

export interface UpgradeDef {
  key: UpgradeKey;
  label: string;
  shortLabel: string;
  description: string;
}

export const UPGRADE_DEFS: UpgradeDef[] = [
  {
    key: 'engine',
    label: 'Twin-Turbo Engine',
    shortLabel: 'Engine',
    description: '+10 km/h top speed & +6% acceleration per stage',
  },
  {
    key: 'nitro',
    label: 'High-Flow Nitro Tank',
    shortLabel: 'Nitro',
    description: '-11% Nitro burn rate & sharper boost surge per stage',
  },
  {
    key: 'tires',
    label: 'Semi-Slick Grip Tires',
    shortLabel: 'Grip Tires',
    description: '+8% cornering response & wet-road stability per stage',
  },
  {
    key: 'armor',
    label: 'Reinforced Roll Cage',
    shortLabel: 'Armor',
    description: 'Stage 1: faster impact recovery · Stages 2 & 3: +1 Max Armor each',
  },
];

export function sanitizeUpgrades(raw: Partial<CarUpgrades> | undefined | null): CarUpgrades {
  const clampStage = (v: unknown): number => {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(MAX_UPGRADE_STAGE, Math.floor(n)));
  };
  return {
    engine: clampStage(raw?.engine),
    nitro: clampStage(raw?.nitro),
    tires: clampStage(raw?.tires),
    armor: clampStage(raw?.armor),
  };
}

export function getNextUpgradeCost(currentStage: number): number | null {
  if (currentStage < 0 || currentStage >= MAX_UPGRADE_STAGE) return null;
  return UPGRADE_COSTS[currentStage + 1] ?? null;
}

export function computeUpgradedSpec(spec: CarSpec, rawUpgrades?: Partial<CarUpgrades> | null): CarSpec & {
  extraInvulnSec: number;
  nitroThrustBonus: number;
} {
  const up = sanitizeUpgrades(rawUpgrades);
  const maxSpeedKmh = spec.maxSpeedKmh + up.engine * 10;
  const cruiseSpeedKmh = spec.cruiseSpeedKmh + up.engine * 5;
  const accelRate = Number((spec.accelRate * (1 + up.engine * 0.06)).toFixed(3));
  const handling = Number((spec.handling * (1 + up.tires * 0.08)).toFixed(3));
  const nitroDrainRate = Number((spec.nitroDrainRate * Math.pow(0.89, up.nitro)).toFixed(2));
  const bonusArmor = up.armor >= 3 ? 2 : up.armor >= 2 ? 1 : 0;
  const maxArmor = spec.maxArmor + bonusArmor;

  return {
    ...spec,
    maxSpeedKmh,
    cruiseSpeedKmh,
    accelRate,
    handling,
    nitroDrainRate,
    maxArmor,
    speedRating: Math.min(5, spec.speedRating + (up.engine >= 2 ? 1 : 0)),
    handlingRating: Math.min(5, spec.handlingRating + (up.tires >= 2 ? 1 : 0)),
    armorRating: Math.min(5, spec.armorRating + bonusArmor),
    extraInvulnSec: up.armor >= 1 ? 0.35 : 0,
    nitroThrustBonus: 1 + up.nitro * 0.035,
  };
}

export interface CareerRankTier {
  id: string;
  title: string;
  minXp: number;
  color: string;
}

export const CAREER_RANKS: CareerRankTier[] = [
  { id: 'rookie', title: 'Rookie', minXp: 0, color: '#94A3B8' },
  { id: 'street_ace', title: 'Street Ace', minXp: 1200, color: '#38BDF8' },
  { id: 'phantom', title: 'Highway Phantom', minXp: 3500, color: '#10B981' },
  { id: 'enforcer', title: 'Enforcer', minXp: 7500, color: '#F59E0B' },
  { id: 'interceptor', title: 'Night Interceptor', minXp: 14000, color: '#E63946' },
  { id: 'apex_legend', title: 'Apex Legend', minXp: 25000, color: '#FACC15' },
];

export const GRANDMASTER_RANK: CareerRankTier = {
  id: 'grandmaster',
  title: 'Grandmaster',
  minXp: 0,
  color: '#C084FC',
};

export interface ModeBestScores {
  classic: number;
  blitz: number;
  endless: number;
  hardcore: number;
}

export const EMPTY_MODE_BEST_SCORES: ModeBestScores = {
  classic: 0,
  blitz: 0,
  endless: 0,
  hardcore: 0,
};

export const GRANDMASTER_MODE_TARGETS: ModeBestScores = {
  classic: 750_000,
  blitz: 1_150_000,
  endless: 2_000_000,
  hardcore: 1_250_000,
};

export function hasMetGrandmasterScore(modeBestScores?: Partial<ModeBestScores> | null): boolean {
  if (!modeBestScores) return false;
  return (
    Number(modeBestScores.classic ?? 0) >= GRANDMASTER_MODE_TARGETS.classic ||
    Number(modeBestScores.blitz ?? 0) >= GRANDMASTER_MODE_TARGETS.blitz ||
    Number(modeBestScores.endless ?? 0) >= GRANDMASTER_MODE_TARGETS.endless ||
    Number(modeBestScores.hardcore ?? 0) >= GRANDMASTER_MODE_TARGETS.hardcore
  );
}

export function isGrandmasterEligible(params: {
  unlockedCount: number;
  totalCars?: number;
  modeBestScores?: Partial<ModeBestScores> | null;
}): boolean {
  const totalCars = params.totalCars ?? CAR_SPECS.length;
  return params.unlockedCount >= totalCars && hasMetGrandmasterScore(params.modeBestScores);
}

export function getCareerRankInfo(
  careerXp: number,
  isGrandmaster = false
): {
  current: CareerRankTier;
  next: CareerRankTier | null;
  progressPct: number;
} {
  if (isGrandmaster) {
    return { current: GRANDMASTER_RANK, next: null, progressPct: 100 };
  }
  const xp = Math.max(0, Math.floor(careerXp || 0));
  let idx = 0;
  for (let i = 0; i < CAREER_RANKS.length; i++) {
    if (xp >= CAREER_RANKS[i].minXp) idx = i;
  }
  const current = CAREER_RANKS[idx];
  const next = CAREER_RANKS[idx + 1] ?? null;
  if (!next) {
    return { current, next: null, progressPct: 100 };
  }
  const span = Math.max(1, next.minXp - current.minXp);
  const progressPct = Math.max(0, Math.min(100, Math.round(((xp - current.minXp) / span) * 100)));
  return { current, next, progressPct };
}

export interface DriverStats {
  credits: number;
  careerXp: number;
  totalDistanceKm: number;
  totalTakedowns: number;
  totalNearMisses: number;
  totalBosses: number;
  totalRuns: number;
  bestScore: number;
}

export const EMPTY_DRIVER_STATS: DriverStats = {
  credits: 0,
  careerXp: 0,
  totalDistanceKm: 0,
  totalTakedowns: 0,
  totalNearMisses: 0,
  totalBosses: 0,
  totalRuns: 0,
  bestScore: 0,
};

export interface CloudGarageState {
  selectedCar: CarSpecId;
  customizations: Record<string, CarCustomization>;
  upgrades: Record<string, CarUpgrades>;
  unlockedCars: string[];
}

export function sanitizeGarageState(raw: unknown): CloudGarageState {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const selectedCar =
    typeof obj.selectedCar === 'string' && VALID_CAR_IDS.has(obj.selectedCar)
      ? obj.selectedCar
      : 'apex';

  const customizations: Record<string, CarCustomization> = {};
  if (obj.customizations && typeof obj.customizations === 'object' && !Array.isArray(obj.customizations)) {
    for (const [carId, custom] of Object.entries(obj.customizations as Record<string, unknown>)) {
      if (VALID_CAR_IDS.has(carId) && custom && typeof custom === 'object' && !Array.isArray(custom)) {
        customizations[carId] = sanitizeCustomization(
          custom as Partial<CarCustomization>,
          getCarSpec(carId).defaultCustomization
        );
      }
    }
  }

  const upgrades: Record<string, CarUpgrades> = {};
  if (obj.upgrades && typeof obj.upgrades === 'object' && !Array.isArray(obj.upgrades)) {
    for (const [carId, up] of Object.entries(obj.upgrades as Record<string, unknown>)) {
      if (VALID_CAR_IDS.has(carId) && up && typeof up === 'object' && !Array.isArray(up)) {
        const clean = sanitizeUpgrades(up as Partial<CarUpgrades>);
        if (clean.engine > 0 || clean.nitro > 0 || clean.tires > 0 || clean.armor > 0) {
          upgrades[carId] = clean;
        }
      }
    }
  }

  const unlockedSet = new Set<string>(STARTER_CAR_IDS);
  if (Array.isArray(obj.unlockedCars)) {
    for (const carId of obj.unlockedCars) {
      if (typeof carId === 'string' && VALID_CAR_IDS.has(carId)) {
        unlockedSet.add(carId);
      }
    }
  }
  const safeSelectedCar = unlockedSet.has(selectedCar) ? selectedCar : 'apex';

  return {
    selectedCar: safeSelectedCar,
    customizations,
    upgrades,
    unlockedCars: Array.from(unlockedSet),
  };
}

export type MissionCadence = 'daily' | 'weekly';
export type MissionMetric = 'nearMisses' | 'distanceKm' | 'takedowns' | 'runs' | 'bosses';

export interface MissionDef {
  id: string;
  cadence: MissionCadence;
  title: string;
  description: string;
  metric: MissionMetric;
  target: number;
  rewardCredits: number;
}

export interface MissionProgressView extends MissionDef {
  progress: number;
  completed: boolean;
  periodKey: string;
}

export const MISSION_CATALOG: MissionDef[] = [
  {
    id: 'daily_near_misses',
    cadence: 'daily',
    title: 'Close Shave',
    description: 'Thread 15 near-misses past highway traffic today.',
    metric: 'nearMisses',
    target: 15,
    rewardCredits: 320,
  },
  {
    id: 'daily_distance',
    cadence: 'daily',
    title: 'Highway Patrol',
    description: 'Cover 8 km of open road across any mode today.',
    metric: 'distanceKm',
    target: 8,
    rewardCredits: 350,
  },
  {
    id: 'daily_takedowns',
    cadence: 'daily',
    title: 'Bumper Check',
    description: 'Take down 4 rival interceptors today.',
    metric: 'takedowns',
    target: 4,
    rewardCredits: 400,
  },
  {
    id: 'weekly_runs',
    cadence: 'weekly',
    title: 'Circuit Regular',
    description: 'Complete 10 solo or multiplayer runs this week.',
    metric: 'runs',
    target: 10,
    rewardCredits: 850,
  },
  {
    id: 'weekly_bosses',
    cadence: 'weekly',
    title: 'Chief Hunter',
    description: 'Wreck 2 Chief Interceptor bosses this week.',
    metric: 'bosses',
    target: 2,
    rewardCredits: 1100,
  },
  {
    id: 'weekly_distance',
    cadence: 'weekly',
    title: 'Cross-Country',
    description: 'Log 35 km of total highway distance this week.',
    metric: 'distanceKm',
    target: 35,
    rewardCredits: 1000,
  },
];

export function getDailyPeriodKey(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function getWeeklyPeriodKey(now = new Date()): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export interface RunRewardInput {
  score: number;
  distanceKm: number;
  nearMisses: number;
  takedowns: number;
  bossesDefeated: number;
  isMultiplayer: boolean;
}

export function computeRunRewards(input: RunRewardInput): {
  raceCredits: number;
  xpEarned: number;
} {
  const score = Math.max(0, Number(input.score) || 0);
  const distanceKm = Math.max(0, Number(input.distanceKm) || 0);
  const nearMisses = Math.max(0, Number(input.nearMisses) || 0);
  const takedowns = Math.max(0, Number(input.takedowns) || 0);
  const bosses = Math.max(0, Number(input.bossesDefeated) || 0);

  const mpBonus = input.isMultiplayer ? 1.2 : 1.0;
  const rawCredits =
    (score / 105 + distanceKm * 20 + nearMisses * 6 + takedowns * 30 + bosses * 180) * mpBonus;
  const raceCredits = Math.max(30, Math.min(6000, Math.round(rawCredits)));

  const rawXp =
    (score / 48 + distanceKm * 36 + nearMisses * 10 + takedowns * 45 + bosses * 250) * mpBonus;
  const xpEarned = Math.max(40, Math.min(12000, Math.round(rawXp)));

  return { raceCredits, xpEarned };
}

export interface GhostSample {
  t: number; // seconds elapsed
  d: number; // distanceKm
  x: number; // xOffset (-1..1)
  n?: boolean; // nitro active
}

export interface GhostReplay {
  username: string;
  carSpec: CarSpecId;
  customization?: CarCustomization;
  score: number;
  gameMode: SoloGameMode;
  samples: GhostSample[];
}

export const MAX_GHOST_SAMPLES = 720;

export function getHardcoreAwareMaxArmor(baseMaxArmor: number, gameMode: SoloGameMode): number {
  return gameMode === 'hardcore' ? 1 : Math.max(1, Math.floor(baseMaxArmor));
}

export function downsampleGhostSamples(
  samples: GhostSample[],
  maxSamples = MAX_GHOST_SAMPLES
): GhostSample[] {
  if (samples.length < maxSamples) return samples;
  const next: GhostSample[] = [];
  for (let i = 0; i < samples.length; i += 2) {
    next.push(samples[i]);
  }
  return next;
}

export function recordGhostSample(
  samples: GhostSample[],
  rawSample: GhostSample,
  intervalSec: number,
  maxSamples = MAX_GHOST_SAMPLES
): { intervalSec: number } {
  let nextInterval = intervalSec;
  if (samples.length >= maxSamples) {
    const compacted = downsampleGhostSamples(samples, maxSamples);
    samples.length = 0;
    samples.push(...compacted);
    nextInterval = intervalSec * 2;
  }

  const prev = samples.length > 0 ? samples[samples.length - 1] : null;
  const t = Number(Math.max(0, Math.min(36000, rawSample.t)).toFixed(2));
  const d = Number(Math.max(0, Math.min(5000, rawSample.d)).toFixed(4));
  const x = Number(Math.max(-1.0, Math.min(1.0, rawSample.x)).toFixed(3));
  const safeT = prev ? Math.max(prev.t, t) : t;
  const safeD = prev ? Math.max(prev.d, d) : d;

  samples.push({
    t: safeT,
    d: safeD,
    x,
    n: rawSample.n ? true : undefined,
  });

  return { intervalSec: nextInterval };
}

export function finalizeGhostSamples(
  samples: GhostSample[],
  rawEnd: GhostSample,
  maxSamples = MAX_GHOST_SAMPLES
): void {
  const t = Number(Math.max(0, Math.min(36000, rawEnd.t)).toFixed(2));
  const d = Number(Math.max(0, Math.min(5000, rawEnd.d)).toFixed(4));
  const x = Number(Math.max(-1.0, Math.min(1.0, rawEnd.x)).toFixed(3));

  if (samples.length === 0) {
    samples.push({ t, d, x, n: rawEnd.n ? true : undefined });
    return;
  }

  const isAtCap = samples.length >= maxSamples;
  const compareIdx = isAtCap ? samples.length - 2 : samples.length - 1;
  const prev = compareIdx >= 0 ? samples[compareIdx] : null;
  const last = samples[samples.length - 1];

  const safeT = prev ? Math.max(prev.t, last.t, t) : Math.max(last.t, t);
  const safeD = prev ? Math.max(prev.d, last.d, d) : Math.max(last.d, d);
  const endSample: GhostSample = {
    t: safeT,
    d: safeD,
    x,
    n: rawEnd.n ? true : undefined,
  };

  if (isAtCap) {
    samples[samples.length - 1] = endSample;
    return;
  }

  if (safeT === last.t && safeD === last.d && samples.length >= 4) {
    return;
  }
  samples.push(endSample);
}

export function sanitizeGhostSamples(raw: unknown): GhostSample[] {
  if (!Array.isArray(raw)) return [];
  const cleaned: GhostSample[] = [];
  const limit = Math.min(raw.length, MAX_GHOST_SAMPLES); // compact cap via dynamic downsampling
  for (let i = 0; i < limit; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const t = Number(obj.t);
    const d = Number(obj.d);
    const x = Number(obj.x);
    if (!Number.isFinite(t) || !Number.isFinite(d) || !Number.isFinite(x)) continue;
    cleaned.push({
      t: Number(Math.max(0, Math.min(36000, t)).toFixed(2)),
      d: Number(Math.max(0, Math.min(5000, d)).toFixed(4)),
      x: Number(Math.max(-1.0, Math.min(1.0, x)).toFixed(3)),
      n: obj.n ? true : undefined,
    });
  }
  return cleaned;
}

export interface RunSettlementResult {
  raceCredits: number;
  missionCredits: number;
  totalCreditsEarned: number;
  xpEarned: number;
  completedMissions: string[];
  stats: DriverStats;
  missions: MissionProgressView[];
}
