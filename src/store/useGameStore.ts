import { create } from 'zustand';
import type { ArcadeAudio } from '../game/audio';
import type { GameEngine, RunSummary } from '../game/engine';
import {
  ApiErrorCode,
  AuthUser,
  CAR_SPECS,
  CarCustomization,
  CarSpecId,
  CarUpgrades,
  CloudGarageState,
  DEFAULT_CAR_UPGRADES,
  DriverStats,
  EMPTY_DRIVER_STATS,
  EMPTY_MODE_BEST_SCORES,
  GhostReplay,
  HudSnapshot,
  MISSION_CATALOG,
  MissionProgressView,
  ModeBestScores,
  MultiplayerStanding,
  RaceFeedItem,
  RoomSnapshot,
  RunSettlementResult,
  STARTER_CAR_IDS,
  SoloGameMode,
  UpgradeKey,
  VALID_CAR_IDS,
  computeUpgradedSpec,
  getCarSpec,
  getCareerRankInfo,
  getDailyPeriodKey,
  getWeeklyPeriodKey,
  isGrandmasterEligible,
  sanitizeCustomization,
  sanitizeUpgrades,
} from '../game/types';

export const GARAGE_STORAGE_KEY = 'redline_runner_garage_v1';
export const GUEST_CAREER_KEY = 'redline_runner_guest_career_v1';
const LEGACY_SESSION_STORAGE_KEY = 'redline_session_id_v1';

export interface GuestMissionEntry {
  periodKey: string;
  progress: number;
  completed: boolean;
}

export interface GuestCareerState {
  stats: DriverStats;
  missions: Record<string, GuestMissionEntry>;
  modeBestScores?: ModeBestScores;
}

export function clearLegacyStoredSessionId(): void {
  try {
    localStorage.removeItem(LEGACY_SESSION_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

export function detectMobileHardware(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = navigator as Navigator & { userAgentData?: { mobile?: boolean } };
  const isMobileOs =
    nav.userAgentData?.mobile === true ||
    /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent || '');
  const coarsePointer = window.matchMedia?.('(pointer: coarse)').matches ?? false;
  const hasTouch = (navigator.maxTouchPoints ?? 0) > 0;
  const narrowViewport = window.innerWidth < 768;
  return isMobileOs || coarsePointer || (hasTouch && window.innerWidth < 1024) || narrowViewport;
}

export function loadLocalGarageState(): CloudGarageState {
  try {
    const raw = localStorage.getItem(GARAGE_STORAGE_KEY);
    if (!raw) {
      return {
        selectedCar: 'apex',
        customizations: {},
        upgrades: {},
        unlockedCars: [...STARTER_CAR_IDS],
      };
    }
    const parsed = JSON.parse(raw) as {
      selectedCar?: string;
      customizations?: Record<string, Partial<CarCustomization>>;
      upgrades?: Record<string, Partial<CarUpgrades>>;
      unlockedCars?: string[];
    };
    const selectedCar =
      parsed.selectedCar && VALID_CAR_IDS.has(parsed.selectedCar) ? parsed.selectedCar : 'apex';
    const cleanMap: Record<string, CarCustomization> = {};
    if (parsed.customizations && typeof parsed.customizations === 'object') {
      for (const [id, custom] of Object.entries(parsed.customizations)) {
        if (VALID_CAR_IDS.has(id)) {
          cleanMap[id] = sanitizeCustomization(custom, getCarSpec(id).defaultCustomization);
        }
      }
    }
    const cleanUpgrades: Record<string, CarUpgrades> = {};
    if (parsed.upgrades && typeof parsed.upgrades === 'object') {
      for (const [id, up] of Object.entries(parsed.upgrades)) {
        if (VALID_CAR_IDS.has(id)) {
          cleanUpgrades[id] = sanitizeUpgrades(up);
        }
      }
    }
    const unlockedSet = new Set<string>(STARTER_CAR_IDS);
    if (Array.isArray(parsed.unlockedCars)) {
      for (const id of parsed.unlockedCars) {
        if (typeof id === 'string' && VALID_CAR_IDS.has(id)) unlockedSet.add(id);
      }
    }
    unlockedSet.add(selectedCar);
    for (const id of Object.keys(cleanMap)) unlockedSet.add(id);
    for (const id of Object.keys(cleanUpgrades)) unlockedSet.add(id);
    return {
      selectedCar,
      customizations: cleanMap,
      upgrades: cleanUpgrades,
      unlockedCars: Array.from(unlockedSet),
    };
  } catch {
    return {
      selectedCar: 'apex',
      customizations: {},
      upgrades: {},
      unlockedCars: [...STARTER_CAR_IDS],
    };
  }
}

export function loadGuestCareerState(): GuestCareerState {
  try {
    const raw = localStorage.getItem(GUEST_CAREER_KEY);
    if (!raw) {
      return {
        stats: { ...EMPTY_DRIVER_STATS },
        missions: {},
        modeBestScores: { ...EMPTY_MODE_BEST_SCORES },
      };
    }
    const parsed = JSON.parse(raw) as Partial<GuestCareerState>;
    const s = parsed.stats;
    const mb = parsed.modeBestScores;
    return {
      stats: {
        credits: Math.max(0, Number(s?.credits) || 0),
        careerXp: Math.max(0, Number(s?.careerXp) || 0),
        totalDistanceKm: Math.max(0, Number(s?.totalDistanceKm) || 0),
        totalTakedowns: Math.max(0, Number(s?.totalTakedowns) || 0),
        totalNearMisses: Math.max(0, Number(s?.totalNearMisses) || 0),
        totalBosses: Math.max(0, Number(s?.totalBosses) || 0),
        totalRuns: Math.max(0, Number(s?.totalRuns) || 0),
        bestScore: Math.max(0, Number(s?.bestScore) || 0),
      },
      missions: parsed.missions && typeof parsed.missions === 'object' ? parsed.missions : {},
      modeBestScores: {
        classic: Math.max(0, Number(mb?.classic) || 0),
        blitz: Math.max(0, Number(mb?.blitz) || 0),
        endless: Math.max(0, Number(mb?.endless) || 0),
        hardcore: Math.max(0, Number(mb?.hardcore) || 0),
      },
    };
  } catch {
    return {
      stats: { ...EMPTY_DRIVER_STATS },
      missions: {},
      modeBestScores: { ...EMPTY_MODE_BEST_SCORES },
    };
  }
}

export function buildGuestMissionsView(record: Record<string, GuestMissionEntry>): MissionProgressView[] {
  const dailyKey = getDailyPeriodKey();
  const weeklyKey = getWeeklyPeriodKey();
  return MISSION_CATALOG.map((m) => {
    const periodKey = m.cadence === 'daily' ? dailyKey : weeklyKey;
    const saved = record[m.id];
    const valid = saved && saved.periodKey === periodKey;
    return {
      ...m,
      progress: valid ? Math.min(m.target, saved.progress) : 0,
      completed: valid ? Boolean(saved.completed) : false,
      periodKey,
    };
  });
}

export const INITIAL_HUD: HudSnapshot = {
  status: 'TITLE',
  gameMode: 'classic',
  carSpec: 'apex',
  score: 0,
  highScore: 0,
  speedKmh: 160,
  nitro: 100,
  isNitroActive: false,
  armor: 3,
  maxArmor: 3,
  timeLeft: 45,
  sector: 1,
  biome: 'canyon',
  timeOfDay: 'day',
  weather: 'clear',
  distanceKm: 0,
  combo: 1,
  comboTimer: 0,
  nearMissCount: 0,
  takedowns: 0,
  bossesDefeated: 0,
  bossActive: false,
  bossHp: 0,
  bossMaxHp: 0,
  ghostEnabled: false,
  ghostLabel: null,
  ghostGapKm: null,
  peakSpeedKmh: 160,
  sectorBanner: null,
  calloutText: null,
  calloutTone: 'amber',
  isNewBest: false,
  isMultiplayer: false,
  multiplayerRank: 1,
  multiplayerTotal: 1,
};

// Imperative runtime handles (kept out of reactive state to avoid extra renders)
let engineRuntime: GameEngine | null = null;
let audioRuntime: ArcadeAudio | null = null;
let wsRuntime: WebSocket | null = null;

export function setEngineRuntime(engine: GameEngine | null): void {
  engineRuntime = engine;
}

export function getEngineRuntime(): GameEngine | null {
  return engineRuntime;
}

export function setAudioRuntime(audio: ArcadeAudio | null): void {
  audioRuntime = audio;
}

export function getAudioRuntime(): ArcadeAudio | null {
  return audioRuntime;
}

export function setWsRuntime(ws: WebSocket | null): void {
  wsRuntime = ws;
}

export function getWsRuntime(): WebSocket | null {
  return wsRuntime;
}

export function sendWsMessage(payload: unknown): void {
  const ws = wsRuntime;
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // ignore transient socket errors during disconnect
    }
  }
}

export function sendRaceTelemetryMessage(telemetry: Record<string, unknown>): void {
  const ws = wsRuntime;
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify({ type: 'race:telemetry', ...telemetry }));
    } catch {
      // ignore transient socket errors during disconnect
    }
  }
}

export function syncLobbyCarState(
  carSpec: CarSpecId,
  customization: CarCustomization,
  upgrades: CarUpgrades
): void {
  const { room } = useGameStore.getState();
  if (room && room.status === 'LOBBY') {
    sendWsMessage({ type: 'room:car', carSpec, customization, upgrades });
  }
}

function getInitialInviteCode(): string | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const code = params.get('room');
  return code ? code.trim().toUpperCase() : null;
}

function getInitialOfflineState(): boolean {
  if (typeof navigator === 'undefined') return false;
  return navigator.onLine === false;
}

export type PostAuthIntent = 'multiplayer' | 'leaderboard' | 'save_score' | null;

type Updater<T> = T | ((prev: T) => T);

function resolveUpdater<T>(updater: Updater<T>, prev: T): T {
  return typeof updater === 'function' ? (updater as (p: T) => T)(prev) : updater;
}

export interface GameStoreState {
  // HUD
  hud: HudSnapshot;
  setHud: (hud: HudSnapshot) => void;

  // Auth & Garage & Settings
  authToken: string | null;
  authUser: AuthUser | null;
  authChecked: boolean;
  selectedCar: CarSpecId;
  customizations: Record<string, CarCustomization>;
  guestUpgrades: Record<string, CarUpgrades>;
  guestUnlockedCars: string[];
  guestCareer: GuestCareerState;
  soloMode: SoloGameMode;
  mpQuickMode: SoloGameMode;
  isMuted: boolean;
  isMobileMode: boolean;
  autoAccelerate: boolean;
  tiltEnabled: boolean;
  hapticsEnabled: boolean;
  ghostEnabled: boolean;
  upgradingKey: UpgradeKey | null;
  upgradeError: string | null;
  unlockingCarId: CarSpecId | null;
  unlockError: string | null;

  // Run lifecycle
  ghostReplay: GhostReplay | null;
  ghostLoading: boolean;
  lastRunSummary: RunSummary | null;
  lastSettlement: RunSettlementResult | null;
  scoreSaved: boolean;
  scoreError: string | null;
  scoreErrorCode: ApiErrorCode | null;
  runTokenWarning: string | null;
  scoreSaveVersion: number;

  // Network
  isOffline: boolean;

  // Multiplayer
  wsConnected: boolean;
  wsError: string | null;
  room: RoomSnapshot | null;
  standings: MultiplayerStanding[] | null;
  raceFeed: RaceFeedItem[];
  pendingInviteCode: string | null;

  // UI overlays
  showGarage: boolean;
  showMissions: boolean;
  showAuthModal: boolean;
  showProfileModal: boolean;
  showHelpModal: boolean;
  showLeaderboard: boolean;
  showMultiplayer: boolean;
  authContextMsg: string | null;
  postAuthIntent: PostAuthIntent;

  // Actions
  setAuthToken: (token: string | null) => void;
  setAuthUser: (updater: Updater<AuthUser | null>) => void;
  setAuthChecked: (checked: boolean) => void;
  setSelectedCar: (car: CarSpecId) => void;
  setCustomizations: (updater: Updater<Record<string, CarCustomization>>) => void;
  setGuestUpgrades: (updater: Updater<Record<string, CarUpgrades>>) => void;
  setGuestUnlockedCars: (updater: Updater<string[]>) => void;
  setGuestCareer: (updater: Updater<GuestCareerState>) => void;
  setSoloMode: (mode: SoloGameMode) => void;
  setMpQuickMode: (mode: SoloGameMode) => void;
  setIsMuted: (muted: boolean) => void;
  setIsMobileMode: (mobile: boolean) => void;
  setAutoAccelerate: (updater: Updater<boolean>) => void;
  setTiltEnabled: (tilt: boolean) => void;
  setHapticsEnabled: (updater: Updater<boolean>) => void;
  setGhostEnabled: (updater: Updater<boolean>) => void;
  setUpgradingKey: (key: UpgradeKey | null) => void;
  setUpgradeError: (err: string | null) => void;
  setUnlockingCarId: (carId: CarSpecId | null) => void;
  setUnlockError: (err: string | null) => void;

  setGhostReplay: (ghost: GhostReplay | null) => void;
  setGhostLoading: (loading: boolean) => void;
  setLastRunSummary: (summary: RunSummary | null) => void;
  setLastSettlement: (settlement: RunSettlementResult | null) => void;
  setScoreSaved: (saved: boolean) => void;
  setScoreError: (err: string | null, code?: ApiErrorCode | null) => void;
  setRunTokenWarning: (warn: string | null) => void;
  bumpScoreSaveVersion: () => void;

  setIsOffline: (offline: boolean) => void;

  setWsConnected: (connected: boolean) => void;
  setWsError: (err: string | null) => void;
  setRoom: (room: RoomSnapshot | null) => void;
  setStandings: (standings: MultiplayerStanding[] | null) => void;
  setRaceFeed: (updater: Updater<RaceFeedItem[]>) => void;
  setPendingInviteCode: (code: string | null) => void;

  setShowGarage: (show: boolean) => void;
  setShowMissions: (show: boolean) => void;
  setShowAuthModal: (show: boolean) => void;
  setShowProfileModal: (show: boolean) => void;
  setShowHelpModal: (show: boolean) => void;
  setShowLeaderboard: (show: boolean) => void;
  setShowMultiplayer: (show: boolean) => void;
  setAuthContextMsg: (msg: string | null) => void;
  setPostAuthIntent: (intent: PostAuthIntent) => void;
}

const initialGarage =
  typeof window !== 'undefined'
    ? loadLocalGarageState()
    : {
        selectedCar: 'apex' as CarSpecId,
        customizations: {},
        upgrades: {},
        unlockedCars: [...STARTER_CAR_IDS],
      };

const initialCareer =
  typeof window !== 'undefined'
    ? loadGuestCareerState()
    : {
        stats: { ...EMPTY_DRIVER_STATS },
        missions: {},
        modeBestScores: { ...EMPTY_MODE_BEST_SCORES },
      };

const initialMobile = detectMobileHardware();

export const useGameStore = create<GameStoreState>((set) => ({
  hud: INITIAL_HUD,
  setHud: (hud) => set({ hud }),

  authToken: null,
  authUser: null,
  authChecked: false,
  selectedCar: initialGarage.selectedCar,
  customizations: initialGarage.customizations,
  guestUpgrades: initialGarage.upgrades,
  guestUnlockedCars: initialGarage.unlockedCars,
  guestCareer: initialCareer,
  soloMode: 'classic',
  mpQuickMode: 'classic',
  isMuted: false,
  isMobileMode: initialMobile,
  autoAccelerate: initialMobile,
  tiltEnabled: false,
  hapticsEnabled: true,
  ghostEnabled: false,
  upgradingKey: null,
  upgradeError: null,
  unlockingCarId: null,
  unlockError: null,

  ghostReplay: null,
  ghostLoading: false,
  lastRunSummary: null,
  lastSettlement: null,
  scoreSaved: false,
  scoreError: null,
  scoreErrorCode: null,
  runTokenWarning: null,
  scoreSaveVersion: 0,

  isOffline: getInitialOfflineState(),

  wsConnected: false,
  wsError: null,
  room: null,
  standings: null,
  raceFeed: [],
  pendingInviteCode: getInitialInviteCode(),

  showGarage: false,
  showMissions: false,
  showAuthModal: false,
  showProfileModal: false,
  showHelpModal: false,
  showLeaderboard: false,
  showMultiplayer: false,
  authContextMsg: null,
  postAuthIntent: null,

  setAuthToken: (authToken) => set({ authToken }),
  setAuthUser: (updater) => set((s) => ({ authUser: resolveUpdater(updater, s.authUser) })),
  setAuthChecked: (authChecked) => set({ authChecked }),
  setSelectedCar: (selectedCar) => set({ selectedCar }),
  setCustomizations: (updater) =>
    set((s) => ({ customizations: resolveUpdater(updater, s.customizations) })),
  setGuestUpgrades: (updater) =>
    set((s) => ({ guestUpgrades: resolveUpdater(updater, s.guestUpgrades) })),
  setGuestUnlockedCars: (updater) =>
    set((s) => ({ guestUnlockedCars: resolveUpdater(updater, s.guestUnlockedCars) })),
  setGuestCareer: (updater) =>
    set((s) => ({ guestCareer: resolveUpdater(updater, s.guestCareer) })),
  setSoloMode: (soloMode) => set({ soloMode }),
  setMpQuickMode: (mpQuickMode) => set({ mpQuickMode }),
  setIsMuted: (isMuted) => set({ isMuted }),
  setIsMobileMode: (isMobileMode) => set({ isMobileMode }),
  setAutoAccelerate: (updater) =>
    set((s) => ({ autoAccelerate: resolveUpdater(updater, s.autoAccelerate) })),
  setTiltEnabled: (tiltEnabled) => set({ tiltEnabled }),
  setHapticsEnabled: (updater) =>
    set((s) => ({ hapticsEnabled: resolveUpdater(updater, s.hapticsEnabled) })),
  setGhostEnabled: (updater) =>
    set((s) => ({ ghostEnabled: resolveUpdater(updater, s.ghostEnabled) })),
  setUpgradingKey: (upgradingKey) => set({ upgradingKey }),
  setUpgradeError: (upgradeError) => set({ upgradeError }),
  setUnlockingCarId: (unlockingCarId) => set({ unlockingCarId }),
  setUnlockError: (unlockError) => set({ unlockError }),

  setGhostReplay: (ghostReplay) => set({ ghostReplay }),
  setGhostLoading: (ghostLoading) => set({ ghostLoading }),
  setLastRunSummary: (lastRunSummary) => set({ lastRunSummary }),
  setLastSettlement: (lastSettlement) => set({ lastSettlement }),
  setScoreSaved: (scoreSaved) => set({ scoreSaved }),
  setScoreError: (scoreError, scoreErrorCode = null) =>
    set({ scoreError, scoreErrorCode: scoreError ? scoreErrorCode : null }),
  setRunTokenWarning: (runTokenWarning) => set({ runTokenWarning }),
  bumpScoreSaveVersion: () => set((s) => ({ scoreSaveVersion: s.scoreSaveVersion + 1 })),

  setIsOffline: (isOffline) => set({ isOffline }),

  setWsConnected: (wsConnected) => set({ wsConnected }),
  setWsError: (wsError) => set({ wsError }),
  setRoom: (room) => set({ room }),
  setStandings: (standings) => set({ standings }),
  setRaceFeed: (updater) => set((s) => ({ raceFeed: resolveUpdater(updater, s.raceFeed) })),
  setPendingInviteCode: (pendingInviteCode) => set({ pendingInviteCode }),

  setShowGarage: (showGarage) => set({ showGarage }),
  setShowMissions: (showMissions) => set({ showMissions }),
  setShowAuthModal: (showAuthModal) => set({ showAuthModal }),
  setShowProfileModal: (showProfileModal) => set({ showProfileModal }),
  setShowHelpModal: (showHelpModal) => set({ showHelpModal }),
  setShowLeaderboard: (showLeaderboard) => set({ showLeaderboard }),
  setShowMultiplayer: (showMultiplayer) => set({ showMultiplayer }),
  setAuthContextMsg: (authContextMsg) => set({ authContextMsg }),
  setPostAuthIntent: (postAuthIntent) => set({ postAuthIntent }),
}));

export function computeDerivedGarageState(s: Pick<
  GameStoreState,
  'authUser' | 'selectedCar' | 'customizations' | 'guestUpgrades' | 'guestUnlockedCars' | 'guestCareer'
>) {
  const activeUnlockedCars = Array.from(
    new Set<string>([
      ...STARTER_CAR_IDS,
      ...(s.authUser?.garage?.unlockedCars ?? s.guestUnlockedCars),
    ])
  );
  const activeUpgradesMap = s.authUser?.garage?.upgrades ?? s.guestUpgrades;
  const activeUpgrades = activeUpgradesMap[s.selectedCar] ?? DEFAULT_CAR_UPGRADES;
  const activeCredits = s.authUser ? s.authUser.credits ?? 0 : s.guestCareer.stats.credits;
  const activeCareerXp = s.authUser ? s.authUser.careerXp ?? 0 : s.guestCareer.stats.careerXp;
  const activeStats = s.authUser?.stats ?? s.guestCareer.stats;
  const activeMissions = s.authUser?.missions ?? buildGuestMissionsView(s.guestCareer.missions);
  const activeModeBestScores: ModeBestScores =
    s.authUser?.modeBestScores ?? s.guestCareer.modeBestScores ?? EMPTY_MODE_BEST_SCORES;
  const activeIsGrandmaster = s.authUser
    ? Boolean(s.authUser.isGrandmaster)
    : isGrandmasterEligible({
        unlockedCount: activeUnlockedCars.length,
        totalCars: CAR_SPECS.length,
        modeBestScores: activeModeBestScores,
      });
  const rankInfo = getCareerRankInfo(activeCareerXp, activeIsGrandmaster);
  const activeSpec = getCarSpec(s.selectedCar);
  const effectiveSpec = computeUpgradedSpec(activeSpec, activeUpgrades);
  const activeCustom = s.customizations[activeSpec.id] ?? activeSpec.defaultCustomization;

  return {
    activeUnlockedCars,
    activeUpgradesMap,
    activeUpgrades,
    activeCredits,
    activeCareerXp,
    activeStats,
    activeMissions,
    activeModeBestScores,
    activeIsGrandmaster,
    rankInfo,
    activeSpec,
    effectiveSpec,
    activeCustom,
  };
}
