import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Volume2,
  VolumeX,
  Play,
  Users,
  Trophy,
  User,
  LogOut,
  Wrench,
  Pencil,
  HelpCircle,
  Target,
  Coins,
  Ghost,
} from 'lucide-react';
import { API_URL, WS_URL, apiFetch, readJsonResponse } from './api';
import { ArcadeAudio } from './game/audio';
import { GameEngine, RunSummary } from './game/engine';
import {
  AuthUser,
  CAR_CLASSES,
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
  InputState,
  MISSION_CATALOG,
  MissionProgressView,
  ModeBestScores,
  MultiplayerStanding,
  RaceFeedItem,
  RemoteRacer,
  RoomSnapshot,
  RunSettlementResult,
  SOLO_GAME_MODES,
  STARTER_CAR_IDS,
  SoloGameMode,
  UpgradeKey,
  UserSettings,
  VALID_CAR_IDS,
  computeRunRewards,
  computeUpgradedSpec,
  getCarSpec,
  getCarUnlockCost,
  getCareerRankInfo,
  getDailyPeriodKey,
  getEffectiveMaxSpeedKmh,
  getNextUpgradeCost,
  getWeeklyPeriodKey,
  isGrandmasterEligible,
  sanitizeCustomization,
  sanitizeUpgrades,
} from './game/types';
import { CarSpotlightSvg, TitleLogo } from './components/TitleLogo';
import { GameHUD } from './components/GameHUD';
import { AuthModal } from './components/AuthModal';
import { LeaderboardModal } from './components/LeaderboardModal';
import { MultiplayerModal } from './components/MultiplayerModal';
import { GarageDrawer } from './components/GarageDrawer';
import { DriverAvatar } from './components/DriverAvatar';
import { DriverIdentity } from './components/DriverIdentity';
import { ProfileModal } from './components/ProfileModal';
import { HowToPlayModal } from './components/HowToPlayModal';
import { MissionsCareerModal } from './components/MissionsCareerModal';

const GARAGE_STORAGE_KEY = 'redline_runner_garage_v1';
const GUEST_CAREER_KEY = 'redline_runner_guest_career_v1';
const LEGACY_SESSION_STORAGE_KEY = 'redline_session_id_v1';

function clearLegacyStoredSessionId(): void {
  try {
    localStorage.removeItem(LEGACY_SESSION_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

const INITIAL_HUD: HudSnapshot = {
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

interface GuestMissionEntry {
  periodKey: string;
  progress: number;
  completed: boolean;
}

interface GuestCareerState {
  stats: DriverStats;
  missions: Record<string, GuestMissionEntry>;
  modeBestScores?: ModeBestScores;
}

function detectMobileHardware(): boolean {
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

function getDefaultSettings(mobileMode: boolean): UserSettings {
  return {
    soloMode: 'classic',
    isMuted: false,
    autoAccelerate: mobileMode,
    tiltEnabled: false,
    hapticsEnabled: true,
    ghostEnabled: false,
  };
}

function loadLocalGarageState(): CloudGarageState {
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

function loadGuestCareerState(): GuestCareerState {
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

function buildGuestMissionsView(record: Record<string, GuestMissionEntry>): MissionProgressView[] {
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

function settleGuestRunState(
  prev: GuestCareerState,
  summary: RunSummary
): { next: GuestCareerState; settlement: RunSettlementResult } {
  const { raceCredits, xpEarned } = computeRunRewards({
    score: summary.score,
    distanceKm: summary.distanceKm,
    nearMisses: summary.nearMissCount,
    takedowns: summary.takedowns,
    bossesDefeated: summary.bossesDefeated,
    isMultiplayer: summary.isMultiplayer,
  });

  const dailyKey = getDailyPeriodKey();
  const weeklyKey = getWeeklyPeriodKey();
  const nextMissions: Record<string, GuestMissionEntry> = { ...prev.missions };
  let missionCredits = 0;
  const completedMissions: string[] = [];

  for (const m of MISSION_CATALOG) {
    const periodKey = m.cadence === 'daily' ? dailyKey : weeklyKey;
    const existing = nextMissions[m.id];
    const baseProgress = existing && existing.periodKey === periodKey ? existing.progress : 0;
    const wasCompleted = existing && existing.periodKey === periodKey ? existing.completed : false;

    let delta = 0;
    if (m.metric === 'nearMisses') delta = summary.nearMissCount;
    else if (m.metric === 'distanceKm') delta = summary.distanceKm;
    else if (m.metric === 'takedowns') delta = summary.takedowns;
    else if (m.metric === 'bosses') delta = summary.bossesDefeated;
    else if (m.metric === 'runs') delta = 1;

    const updatedProgress = Math.min(m.target, Number((baseProgress + delta).toFixed(2)));
    const nowCompleted = wasCompleted || updatedProgress >= m.target;
    if (!wasCompleted && nowCompleted) {
      missionCredits += m.rewardCredits;
      completedMissions.push(m.title);
    }

    nextMissions[m.id] = {
      periodKey,
      progress: updatedProgress,
      completed: nowCompleted,
    };
  }

  const totalCreditsEarned = raceCredits + missionCredits;
  const nextStats: DriverStats = {
    credits: prev.stats.credits + totalCreditsEarned,
    careerXp: prev.stats.careerXp + xpEarned,
    totalDistanceKm: Number((prev.stats.totalDistanceKm + summary.distanceKm).toFixed(2)),
    totalTakedowns: prev.stats.totalTakedowns + summary.takedowns,
    totalNearMisses: prev.stats.totalNearMisses + summary.nearMissCount,
    totalBosses: prev.stats.totalBosses + summary.bossesDefeated,
    totalRuns: prev.stats.totalRuns + 1,
    bestScore: Math.max(prev.stats.bestScore, summary.score),
  };

  const prevModeBests: ModeBestScores = {
    ...EMPTY_MODE_BEST_SCORES,
    ...(prev.modeBestScores ?? {}),
  };
  const nextModeBestScores: ModeBestScores = summary.isMultiplayer
    ? prevModeBests
    : {
        ...prevModeBests,
        [summary.gameMode]: Math.max(prevModeBests[summary.gameMode] ?? 0, summary.score),
      };

  const next: GuestCareerState = {
    stats: nextStats,
    missions: nextMissions,
    modeBestScores: nextModeBestScores,
  };
  return {
    next,
    settlement: {
      raceCredits,
      missionCredits,
      totalCreditsEarned,
      xpEarned,
      completedMissions,
      stats: nextStats,
      missions: buildGuestMissionsView(nextMissions),
    },
  };
}

export default function App() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<GameEngine | null>(null);
  const audioRef = useRef<ArcadeAudio | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const skipNextCloudSyncRef = useRef(false);
  const lastSyncedGarageJsonRef = useRef('');
  const skipNextSettingsSyncRef = useRef(false);
  const lastSyncedSettingsJsonRef = useRef('');
  const activeRunTokenPromiseRef = useRef<Promise<string | null> | null>(null);
  const lastRunTokenRef = useRef<string | null>(null);
  const runTokenSeqRef = useRef(0);

  const [initialGarage] = useState(() => loadLocalGarageState());
  const [hud, setHud] = useState<HudSnapshot>(INITIAL_HUD);
  const [selectedCar, setSelectedCar] = useState<CarSpecId>(initialGarage.selectedCar);
  const [customizations, setCustomizations] = useState<Record<string, CarCustomization>>(
    initialGarage.customizations
  );
  const [guestUpgrades, setGuestUpgrades] = useState<Record<string, CarUpgrades>>(
    initialGarage.upgrades
  );
  const [guestUnlockedCars, setGuestUnlockedCars] = useState<string[]>(
    initialGarage.unlockedCars
  );
  const [guestCareer, setGuestCareer] = useState<GuestCareerState>(() => loadGuestCareerState());
  const [isMuted, setIsMuted] = useState(false);

  // Automatic OS & hardware background detection + mobile tilt/haptics
  const [isMobileMode, setIsMobileMode] = useState<boolean>(() => detectMobileHardware());
  const [autoAccelerate, setAutoAccelerate] = useState<boolean>(() => detectMobileHardware());
  const [tiltEnabled, setTiltEnabled] = useState<boolean>(false);
  const [hapticsEnabled, setHapticsEnabled] = useState<boolean>(true);

  // Auth state (in-memory bearer token + HttpOnly cookie; no session ID stored in localStorage).
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [authUser, setAuthUser] = useState<AuthUser | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const didManualAuthRef = useRef(false);
  const authTokenRef = useRef<string | null>(null);
  const authUserRef = useRef<AuthUser | null>(null);
  authTokenRef.current = authToken;
  authUserRef.current = authUser;
  const authUserId = authUser?.id ?? null;

  // Derived career and garage state (cloud when signed in, localStorage for guests).
  const activeUnlockedCars = Array.from(
    new Set<string>([
      ...STARTER_CAR_IDS,
      ...(authUser?.garage?.unlockedCars ?? guestUnlockedCars),
    ])
  );
  const activeUpgradesMap = authUser?.garage?.upgrades ?? guestUpgrades;
  const activeUpgrades = activeUpgradesMap[selectedCar] ?? DEFAULT_CAR_UPGRADES;
  const activeCredits = authUser ? authUser.credits ?? 0 : guestCareer.stats.credits;
  const activeCareerXp = authUser ? authUser.careerXp ?? 0 : guestCareer.stats.careerXp;
  const activeStats = authUser?.stats ?? guestCareer.stats;
  const activeMissions = authUser?.missions ?? buildGuestMissionsView(guestCareer.missions);
  const activeModeBestScores: ModeBestScores =
    authUser?.modeBestScores ?? guestCareer.modeBestScores ?? EMPTY_MODE_BEST_SCORES;
  const activeIsGrandmaster = authUser
    ? Boolean(authUser.isGrandmaster)
    : isGrandmasterEligible({
        unlockedCount: activeUnlockedCars.length,
        totalCars: CAR_SPECS.length,
        modeBestScores: activeModeBestScores,
      });
  const rankInfo = getCareerRankInfo(activeCareerXp, activeIsGrandmaster);

  const activeSpec = getCarSpec(selectedCar);
  const effectiveSpec = computeUpgradedSpec(activeSpec, activeUpgrades);
  const activeCustom = customizations[activeSpec.id] ?? activeSpec.defaultCustomization;

  // Modals & Drawers
  const [soloMode, setSoloMode] = useState<SoloGameMode>('classic');
  const [mpQuickMode, setMpQuickMode] = useState<SoloGameMode>('classic');
  const [showGarage, setShowGarage] = useState(false);
  const [showMissions, setShowMissions] = useState(false);
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [showProfileModal, setShowProfileModal] = useState(false);
  const [showHelpModal, setShowHelpModal] = useState(false);
  const [authContextMsg, setAuthContextMsg] = useState<string | null>(null);
  const [postAuthIntent, setPostAuthIntent] = useState<'multiplayer' | 'leaderboard' | 'save_score' | null>(null);
  const [showLeaderboard, setShowLeaderboard] = useState(false);
  const [showMultiplayer, setShowMultiplayer] = useState(false);

  // Upgrades & car unlock purchase feedback
  const [upgradingKey, setUpgradingKey] = useState<UpgradeKey | null>(null);
  const [upgradeError, setUpgradeError] = useState<string | null>(null);
  const [unlockingCarId, setUnlockingCarId] = useState<CarSpecId | null>(null);
  const [unlockError, setUnlockError] = useState<string | null>(null);

  // Ghost Rival state
  const [ghostEnabled, setGhostEnabled] = useState(false);
  const [ghostReplay, setGhostReplay] = useState<GhostReplay | null>(null);
  const [ghostLoading, setGhostLoading] = useState(false);

  // Score & settlement persistence state
  const [lastRunSummary, setLastRunSummary] = useState<RunSummary | null>(null);
  const [lastSettlement, setLastSettlement] = useState<RunSettlementResult | null>(null);
  const [scoreSaved, setScoreSaved] = useState(false);
  const [scoreError, setScoreError] = useState<string | null>(null);
  const [runTokenWarning, setRunTokenWarning] = useState<string | null>(null);
  const [scoreSaveVersion, setScoreSaveVersion] = useState(0);

  // Multiplayer WebSocket state
  const [wsConnected, setWsConnected] = useState(false);
  const [wsError, setWsError] = useState<string | null>(null);
  const [room, setRoom] = useState<RoomSnapshot | null>(null);
  const [standings, setStandings] = useState<MultiplayerStanding[] | null>(null);
  const [raceFeed, setRaceFeed] = useState<RaceFeedItem[]>([]);
  const [pendingInviteCode, setPendingInviteCode] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    const params = new URLSearchParams(window.location.search);
    const code = params.get('room');
    return code ? code.trim().toUpperCase() : null;
  });
  const pendingInviteCodeRef = useRef<string | null>(pendingInviteCode);
  pendingInviteCodeRef.current = pendingInviteCode;

  // Prevent search crawlers from indexing invite query URLs (?room=...)
  useEffect(() => {
    if (!pendingInviteCode || typeof document === 'undefined') return;
    const existing = document.querySelector<HTMLMetaElement>('meta[name="robots"]');
    const previousContent = existing?.getAttribute('content') ?? null;
    let injected: HTMLMetaElement | null = null;

    if (existing) {
      existing.setAttribute('content', 'noindex, follow');
    } else {
      injected = document.createElement('meta');
      injected.setAttribute('name', 'robots');
      injected.setAttribute('content', 'noindex, follow');
      document.head.appendChild(injected);
    }

    return () => {
      if (injected && injected.parentNode) {
        injected.parentNode.removeChild(injected);
      } else if (existing) {
        if (previousContent !== null) {
          existing.setAttribute('content', previousContent);
        } else {
          existing.removeAttribute('content');
        }
      }
    };
  }, [pendingInviteCode]);

  const selectedCarRef = useRef<CarSpecId>(selectedCar);
  selectedCarRef.current = selectedCar;
  const activeCustomRef = useRef<CarCustomization>(activeCustom);
  activeCustomRef.current = activeCustom;
  const activeUpgradesRef = useRef<CarUpgrades>(activeUpgrades);
  activeUpgradesRef.current = activeUpgrades;
  const ghostEnabledRef = useRef<boolean>(ghostEnabled);
  ghostEnabledRef.current = ghostEnabled;
  const soloModeRef = useRef<SoloGameMode>(soloMode);
  soloModeRef.current = soloMode;

  const applyAccountGarageAndSettings = useCallback((user: AuthUser) => {
    skipNextCloudSyncRef.current = true;
    if (user.garage) {
      lastSyncedGarageJsonRef.current = JSON.stringify({
        selectedCar: user.garage.selectedCar,
        customizations: user.garage.customizations,
      });
      setSelectedCar(user.garage.selectedCar);
      setCustomizations(user.garage.customizations);
    } else {
      // Never sync guest car/customization onto an account without saved garage data.
      lastSyncedGarageJsonRef.current = JSON.stringify({
        selectedCar: 'apex',
        customizations: {},
      });
      setSelectedCar('apex');
      setCustomizations({});
    }

    skipNextSettingsSyncRef.current = true;
    const nextSettings = user.settings ?? getDefaultSettings(detectMobileHardware());
    lastSyncedSettingsJsonRef.current = JSON.stringify(nextSettings);
    setSoloMode(nextSettings.soloMode);
    setIsMuted(nextSettings.isMuted);
    setAutoAccelerate(nextSettings.autoAccelerate);
    setTiltEnabled(nextSettings.tiltEnabled);
    setHapticsEnabled(nextSettings.hapticsEnabled);
    setGhostEnabled(nextSettings.ghostEnabled);
    if (!nextSettings.ghostEnabled) {
      setGhostReplay(null);
    }
  }, []);

  // Persist guest garage and career only while signed out.
  useEffect(() => {
    if (!authChecked || authUserId) return;
    try {
      localStorage.setItem(
        GARAGE_STORAGE_KEY,
        JSON.stringify({
          selectedCar,
          customizations,
          upgrades: guestUpgrades,
          unlockedCars: guestUnlockedCars,
        })
      );
    } catch {
      // ignore storage errors
    }
  }, [authChecked, authUserId, selectedCar, customizations, guestUpgrades, guestUnlockedCars]);

  useEffect(() => {
    if (!authChecked || authUserId) return;
    try {
      localStorage.setItem(GUEST_CAREER_KEY, JSON.stringify(guestCareer));
    } catch {
      // ignore storage errors
    }
  }, [authChecked, authUserId, guestCareer]);

  // Debounced cloud garage cosmetic sync when authenticated
  useEffect(() => {
    if (!authToken || !authUserId) return;
    const serialized = JSON.stringify({ selectedCar, customizations });
    if (skipNextCloudSyncRef.current) {
      skipNextCloudSyncRef.current = false;
      lastSyncedGarageJsonRef.current = serialized;
      return;
    }
    if (serialized === lastSyncedGarageJsonRef.current) return;
    const timer = window.setTimeout(() => {
      lastSyncedGarageJsonRef.current = serialized;
      void apiFetch(`${API_URL}/api/garage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: serialized,
      }).catch((err) => {
        if (lastSyncedGarageJsonRef.current === serialized) {
          lastSyncedGarageJsonRef.current = '';
        }
        console.warn('Garage sync failed:', err);
      });
    }, 450);
    return () => window.clearTimeout(timer);
  }, [authToken, authUserId, selectedCar, customizations]);

  // Debounced cloud settings sync when authenticated.
  useEffect(() => {
    if (!authToken || !authUserId) return;
    const settingsPayload: UserSettings = {
      soloMode,
      isMuted,
      autoAccelerate,
      tiltEnabled,
      hapticsEnabled,
      ghostEnabled,
    };
    const serialized = JSON.stringify(settingsPayload);
    if (skipNextSettingsSyncRef.current) {
      skipNextSettingsSyncRef.current = false;
      lastSyncedSettingsJsonRef.current = serialized;
      return;
    }
    if (serialized === lastSyncedSettingsJsonRef.current) return;
    const timer = window.setTimeout(() => {
      lastSyncedSettingsJsonRef.current = serialized;
      void apiFetch(`${API_URL}/api/settings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: serialized,
      }).catch((err) => {
        if (lastSyncedSettingsJsonRef.current === serialized) {
          lastSyncedSettingsJsonRef.current = '';
        }
        console.warn('Settings sync failed:', err);
      });
    }, 500);
    return () => window.clearTimeout(timer);
  }, [authToken, authUserId, soloMode, isMuted, autoAccelerate, tiltEnabled, hapticsEnabled, ghostEnabled]);

  // Keep engine high score synced with DB when signed in.
  const authBestScore = authUser?.stats?.bestScore;
  useEffect(() => {
    engineRef.current?.setPersistLocalHighScore(!authUserId);
    if (authUserId && typeof authBestScore === 'number') {
      engineRef.current?.setHighScore(authBestScore);
    }
  }, [authUserId, authBestScore]);

  // Restore session from HttpOnly cookie; clear any legacy localStorage session key.
  useEffect(() => {
    let cancelled = false;
    const restoreSession = async () => {
      try {
        clearLegacyStoredSessionId();
        const res = await apiFetch(`${API_URL}/api/auth/me`);
        if (!res.ok) {
          return;
        }
        const data = await readJsonResponse<{ token?: string; user?: AuthUser }>(res);
        if (cancelled || didManualAuthRef.current || !data.token || !data.user) return;
        setAuthToken(data.token);
        setAuthUser(data.user);
        applyAccountGarageAndSettings(data.user);
      } catch {
        // Offline or unreachable server; stay as guest
      } finally {
        if (!cancelled) {
          setAuthChecked(true);
        }
      }
    };
    void restoreSession();
    return () => {
      cancelled = true;
    };
  }, [applyAccountGarageAndSettings]);

  const fetchGhostForCurrentSetup = useCallback(async (mode: SoloGameMode, carId: CarSpecId) => {
    setGhostLoading(true);
    try {
      const res = await apiFetch(
        `${API_URL}/api/ghost?mode=${encodeURIComponent(mode)}&car=${encodeURIComponent(carId)}`
      );
      if (res.ok) {
        const data = (await res.json()) as { ghost: GhostReplay | null };
        setGhostReplay(data.ghost ?? null);
      } else {
        setGhostReplay(null);
      }
    } catch {
      setGhostReplay(null);
    } finally {
      setGhostLoading(false);
    }
  }, []);

  // Load ghost replay whenever ghost toggle is enabled or mode/car changes
  useEffect(() => {
    if (!ghostEnabled) {
      engineRef.current?.setGhostState(false, null);
      return;
    }
    void fetchGhostForCurrentSetup(soloMode, selectedCar);
  }, [ghostEnabled, soloMode, selectedCar, fetchGhostForCurrentSetup]);

  useEffect(() => {
    engineRef.current?.setGhostState(ghostEnabled, ghostReplay);
  }, [ghostEnabled, ghostReplay]);

  const requestRunToken = useCallback(
    (token: string, carSpec: CarSpecId, gameMode: SoloGameMode): Promise<string | null> => {
      const seq = runTokenSeqRef.current + 1;
      runTokenSeqRef.current = seq;
      lastRunTokenRef.current = null;
      setRunTokenWarning(null);

      const attempt = async (): Promise<{ token: string | null; retryable: boolean }> => {
        try {
          const res = await apiFetch(`${API_URL}/api/runs/start`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ carSpec, gameMode }),
          });
          if (!res.ok) {
            console.warn('Run start token request failed with status', res.status);
            return { token: null, retryable: res.status >= 500 || res.status === 429 };
          }
          const data = await readJsonResponse<{ runToken?: string }>(res);
          const issued =
            typeof data.runToken === 'string' && data.runToken.length > 0 ? data.runToken : null;
          return { token: issued, retryable: false };
        } catch (err) {
          console.warn('Run start token error:', err);
          return { token: null, retryable: true };
        }
      };

      const promise = (async (): Promise<string | null> => {
        let result = await attempt();
        if (!result.token && result.retryable && runTokenSeqRef.current === seq) {
          await new Promise((resolve) => window.setTimeout(resolve, 400));
          if (runTokenSeqRef.current === seq) {
            result = await attempt();
          }
        }
        if (runTokenSeqRef.current === seq) {
          if (result.token) {
            lastRunTokenRef.current = result.token;
            setRunTokenWarning(null);
          } else {
            setRunTokenWarning('Could not connect to record this run — playing unranked.');
          }
        }
        return result.token;
      })();

      activeRunTokenPromiseRef.current = promise;
      return promise;
    },
    []
  );

  const settleRunOnServer = useCallback(
    async (
      token: string,
      summary: RunSummary,
      runToken: string,
      targetUserId?: number
    ) => {
      const requestUserId = targetUserId ?? authUserRef.current?.id ?? null;
      try {
        const res = await apiFetch(`${API_URL}/api/runs/settle`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            runToken,
            carSpec: summary.carSpec,
            gameMode: summary.gameMode,
            score: summary.score,
            distanceKm: summary.distanceKm,
            sector: summary.sector,
            peakSpeedKmh: summary.peakSpeedKmh,
            nearMisses: summary.nearMissCount,
            takedowns: summary.takedowns,
            bossesDefeated: summary.bossesDefeated,
            isMultiplayer: summary.isMultiplayer,
          }),
        });
        if (!res.ok) {
          console.warn('Run settlement failed with status', res.status);
          return;
        }
        const data = await readJsonResponse<RunSettlementResult>(res);
        if (!data.stats || !data.missions) return;
        const settled = data as RunSettlementResult;
        if (requestUserId !== null && authUserRef.current?.id !== requestUserId) return;
        setLastSettlement(settled);
        setAuthUser((prev) =>
          prev && (requestUserId === null || prev.id === requestUserId)
            ? {
                ...prev,
                credits: settled.stats.credits,
                careerXp: settled.stats.careerXp,
                stats: settled.stats,
                missions: settled.missions,
              }
            : prev
        );
      } catch (err) {
        console.warn('Run settlement error:', err);
      }
    },
    []
  );

  const submitScoreToServer = useCallback(
    async (
      token: string,
      summary: RunSummary,
      runToken: string,
      targetUserId?: number
    ) => {
      const requestUserId = targetUserId ?? authUserRef.current?.id ?? null;
      setScoreError(null);
      try {
        const res = await apiFetch(`${API_URL}/api/leaderboard`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            runToken,
            carSpec: summary.carSpec,
            score: summary.score,
            distanceKm: summary.distanceKm,
            sector: summary.sector,
            peakSpeedKmh: summary.peakSpeedKmh,
            nearMisses: summary.nearMissCount,
            takedowns: summary.takedowns,
            bossesDefeated: summary.bossesDefeated,
            mode: summary.isMultiplayer ? 'multiplayer' : 'solo',
            gameMode: summary.gameMode,
            ghostCustomization: summary.customization,
            ghostSamples: summary.ghostSamples,
          }),
        });
        if (!res.ok) {
          let message = `Could not save score (HTTP ${res.status}).`;
          try {
            const errBody = (await res.json()) as { error?: string };
            if (errBody?.error) message = errBody.error;
          } catch {
            // Non-JSON error response
          }
          if (requestUserId === null || authUserRef.current?.id === requestUserId) {
            setScoreError(message);
          }
          return;
        }
        try {
          const data = (await res.json()) as {
            modeBestScores?: ModeBestScores;
            isGrandmaster?: boolean;
            garage?: CloudGarageState;
          };
          setAuthUser((prev) =>
            prev && (requestUserId === null || prev.id === requestUserId)
              ? {
                  ...prev,
                  modeBestScores: data.modeBestScores ?? prev.modeBestScores,
                  isGrandmaster:
                    typeof data.isGrandmaster === 'boolean'
                      ? data.isGrandmaster
                      : prev.isGrandmaster,
                  garage: data.garage ?? prev.garage,
                }
              : prev
          );
        } catch {
          // Ignore non-JSON body on success
        }
        if (requestUserId === null || authUserRef.current?.id === requestUserId) {
          setScoreSaved(true);
          setScoreError(null);
          setScoreSaveVersion((v) => v + 1);
        }
        if (ghostEnabledRef.current && !summary.isMultiplayer) {
          void fetchGhostForCurrentSetup(summary.gameMode, summary.carSpec);
        }
      } catch {
        if (requestUserId === null || authUserRef.current?.id === requestUserId) {
          setScoreError('Unable to reach leaderboard server.');
        }
      }
    },
    [fetchGhostForCurrentSetup]
  );

  // Background OS/device capability & viewport listener
  useEffect(() => {
    const syncHardware = () => {
      setIsMobileMode(detectMobileHardware());
      engineRef.current?.resize();
    };
    const mql = window.matchMedia?.('(pointer: coarse)');
    mql?.addEventListener?.('change', syncHardware);
    window.addEventListener('resize', syncHardware);
    window.addEventListener('orientationchange', syncHardware);
    return () => {
      mql?.removeEventListener?.('change', syncHardware);
      window.removeEventListener('resize', syncHardware);
      window.removeEventListener('orientationchange', syncHardware);
    };
  }, []);

  // Sync mobile settings to engine without overriding manual Auto-Gas toggle.
  useEffect(() => {
    engineRef.current?.setMobileMode(isMobileMode);
  }, [isMobileMode]);

  useEffect(() => {
    engineRef.current?.setAutoAccelerate(autoAccelerate);
  }, [autoAccelerate]);

  useEffect(() => {
    engineRef.current?.setHapticsEnabled(hapticsEnabled);
  }, [hapticsEnabled]);

  useEffect(() => {
    audioRef.current?.setMuted(isMuted);
  }, [isMuted]);

  // Mobile Gyroscope Tilt-to-Steer listener
  useEffect(() => {
    if (!tiltEnabled || !isMobileMode || hud.status !== 'PLAYING') {
      engineRef.current?.setInput({ tiltSteer: 0 });
      return;
    }

    const handleOrientation = (event: DeviceOrientationEvent) => {
      const isLandscape = window.innerWidth > window.innerHeight;
      const rawDeg = isLandscape ? event.beta ?? 0 : event.gamma ?? 0;
      const deadzone = 4;
      const maxTilt = 28;
      if (Math.abs(rawDeg) < deadzone) {
        engineRef.current?.setInput({ tiltSteer: 0 });
        return;
      }
      const signed = rawDeg > 0 ? rawDeg - deadzone : rawDeg + deadzone;
      const normalized = Math.max(-1, Math.min(1, signed / (maxTilt - deadzone)));
      engineRef.current?.setInput({ tiltSteer: normalized });
    };

    window.addEventListener('deviceorientation', handleOrientation);
    return () => {
      window.removeEventListener('deviceorientation', handleOrientation);
      engineRef.current?.setInput({ tiltSteer: 0 });
    };
  }, [tiltEnabled, isMobileMode, hud.status]);

  // Sync active vehicle, customization, & upgrades to engine attract mode
  useEffect(() => {
    engineRef.current?.setCarSpec(selectedCar, activeCustom, activeUpgrades);
  }, [selectedCar, activeCustom, activeUpgrades]);

  // Prompt sign-in for invite links after session check.
  useEffect(() => {
    if (authChecked && pendingInviteCode && !authUser) {
      setAuthContextMsg(`Sign in or create an account to join Room ${pendingInviteCode}.`);
      setPostAuthIntent('multiplayer');
      setShowAuthModal(true);
    }
  }, [authChecked, pendingInviteCode, authUser]);

  // Initialize Canvas GameEngine
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const audio = new ArcadeAudio();
    const engine = new GameEngine(
      canvas,
      audio,
      (snapshot) => setHud(snapshot),
      {
        onRunEnd: (summary) => {
          setLastRunSummary(summary);
          setScoreSaved(false);
          setScoreError(null);
          const token = authTokenRef.current;
          const uid = authUserRef.current?.id;

          const runTokenPromise = activeRunTokenPromiseRef.current;
          const runSeq = runTokenSeqRef.current;
          activeRunTokenPromiseRef.current = null;

          if (token && uid) {
            void (async () => {
              const issuedRunToken = runTokenPromise ? await runTokenPromise : null;
              if (!issuedRunToken) {
                if (runTokenSeqRef.current === runSeq && authUserRef.current?.id === uid) {
                  setScoreError(
                    'Could not verify this run with the server. Start a new run to save your score.'
                  );
                }
                return;
              }
              if (runTokenSeqRef.current === runSeq) {
                lastRunTokenRef.current = issuedRunToken;
              }
              await settleRunOnServer(token, summary, issuedRunToken, uid);
              await submitScoreToServer(token, summary, issuedRunToken, uid);
            })();
          } else {
            lastRunTokenRef.current = null;
            setGuestCareer((prev) => {
              const { next, settlement } = settleGuestRunState(prev, summary);
              setLastSettlement(settlement);
              return next;
            });
          }
        },
        onTelemetry: (telemetry) => {
          const ws = wsRef.current;
          if (ws && ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(JSON.stringify({ type: 'race:telemetry', ...telemetry }));
            } catch {
              // ignore transient socket errors during disconnect
            }
          }
        },
      }
    );

    const mobileNow = detectMobileHardware();
    engine.setMobileMode(mobileNow);
    engine.setAutoAccelerate(mobileNow);
    engine.setHapticsEnabled(true);
    engine.setCarSpec(selectedCarRef.current, activeCustomRef.current, activeUpgradesRef.current);

    audioRef.current = audio;
    engineRef.current = engine;
    engine.startLoop();

    const handleBlur = () => {
      engine.clearInputs();
      if (engine.getStatus() === 'PLAYING') {
        engine.pauseGame();
      }
    };
    const handleVisibility = () => {
      if (document.hidden) {
        handleBlur();
      }
    };
    window.addEventListener('blur', handleBlur);
    document.addEventListener('visibilitychange', handleVisibility);

    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      const code = e.code;
      const status = engine.getStatus();

      // Only block arrow/Space scrolling during active play or pause.
      if (
        (status === 'PLAYING' || status === 'PAUSED') &&
        ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(code)
      ) {
        e.preventDefault();
      }

      if (!e.repeat) {
        if (code === 'KeyM') {
          audio.unlock();
          setIsMuted(audio.toggleMute());
          return;
        }

        if (status === 'PLAYING' && (code === 'Escape' || code === 'KeyP')) {
          engine.pauseGame();
          return;
        }

        if (status === 'PAUSED' && (code === 'Escape' || code === 'KeyP' || code === 'Enter')) {
          engine.resumeGame();
          return;
        }
      }

      if (status !== 'PLAYING') return;

      if (code === 'ArrowLeft' || code === 'KeyA') engine.setInput({ left: true });
      if (code === 'ArrowRight' || code === 'KeyD') engine.setInput({ right: true });
      if (code === 'ArrowUp' || code === 'KeyW') engine.setInput({ up: true });
      if (code === 'ArrowDown' || code === 'KeyS') engine.setInput({ down: true });
      if (code === 'Space' || code === 'ShiftLeft' || code === 'ShiftRight') {
        engine.setInput({ nitro: true });
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      const code = e.code;
      if (code === 'ArrowLeft' || code === 'KeyA') engine.setInput({ left: false });
      if (code === 'ArrowRight' || code === 'KeyD') engine.setInput({ right: false });
      if (code === 'ArrowUp' || code === 'KeyW') engine.setInput({ up: false });
      if (code === 'ArrowDown' || code === 'KeyS') engine.setInput({ down: false });
      if (code === 'Space' || code === 'ShiftLeft' || code === 'ShiftRight') {
        engine.setInput({ nitro: false });
      }
    };

    window.addEventListener('keydown', handleKeyDown, { passive: false });
    window.addEventListener('keyup', handleKeyUp);

    return () => {
      window.removeEventListener('blur', handleBlur);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      engine.stopLoop();
      audio.dispose();
    };
  }, [settleRunOnServer, submitScoreToServer]);

  // WebSocket Multiplayer Connection when authenticated
  useEffect(() => {
    if (!authToken || !authUserId) {
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      setWsConnected(false);
      setRoom(null);
      setStandings(null);
      setRaceFeed([]);
      return;
    }

    let closedByEffect = false;
    let retryAttempt = 0;
    let reconnectTimer: number | null = null;
    let activeSocket: WebSocket | null = null;
    const maxRetries = 5;

    const connect = () => {
      if (closedByEffect) return;

      if (!WS_URL) {
        setWsConnected(false);
        setWsError('Multiplayer requires a secure (HTTPS/WSS) connection.');
        return;
      }

      let ws: WebSocket;
      try {
        ws = new WebSocket(WS_URL);
      } catch {
        setWsConnected(false);
        setWsError('Unable to open multiplayer connection.');
        return;
      }

      activeSocket = ws;
      wsRef.current = ws;

      ws.onopen = () => {
        if (closedByEffect) {
          ws.close();
          return;
        }
        ws.send(JSON.stringify({ type: 'auth', token: authToken }));
      };

      ws.onmessage = (event) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(event.data)) as Record<string, unknown>;
        } catch {
          return;
        }

        const type = String(msg.type || '');
        if (type === 'auth:ok') {
          retryAttempt = 0;
          setWsConnected(true);
          setWsError(null);
          const inviteCode = pendingInviteCodeRef.current;
          if (inviteCode) {
            ws.send(
              JSON.stringify({
                type: 'room:join',
                code: inviteCode,
                carSpec: selectedCarRef.current,
                customization: activeCustomRef.current,
                upgrades: activeUpgradesRef.current,
              })
            );
            pendingInviteCodeRef.current = null;
            setPendingInviteCode(null);
            window.history.replaceState({}, '', window.location.pathname);
            setShowMultiplayer(true);
          }
        } else if (type === 'auth:error') {
          setWsConnected(false);
          setWsError(String(msg.message || 'Multiplayer authentication failed.'));
        } else if (type === 'room:error' || type === 'error') {
          setWsError(String(msg.message || 'Multiplayer error.'));
        } else if (type === 'room:update') {
          const nextRoom = msg.room as RoomSnapshot;
          setRoom(nextRoom);
          setStandings(null);
          setWsError(null);
          if (nextRoom.feed) {
            setRaceFeed(nextRoom.feed);
          }
          if (nextRoom.status === 'LOBBY') {
            if (engineRef.current && engineRef.current.getStatus() !== 'TITLE') {
              engineRef.current.returnToTitle();
            }
            setShowMultiplayer(true);
          } else if (nextRoom.status === 'RACING') {
            const currentStatus = engineRef.current?.getStatus();
            if (currentStatus === 'PLAYING' || currentStatus === 'MP_WAITING') {
              setShowMultiplayer(false);
            } else {
              setWsError(
                'Reconnected to an active race — live standings update until the finish.'
              );
              setShowMultiplayer(true);
            }
          }
        } else if (type === 'room:countdown') {
          setRoom(msg.room as RoomSnapshot);
          audioRef.current?.unlock();
          audioRef.current?.playUiTick();
        } else if (type === 'room:race_start') {
          const activeRoom = msg.room as RoomSnapshot;
          setRoom(activeRoom);
          setStandings(null);
          setRaceFeed(activeRoom.feed ?? []);
          setLastSettlement(null);
          setShowMultiplayer(false);
          const me = activeRoom.players.find((p) => p.userId === authUserRef.current?.id);
          const carToUse = me?.carSpec ?? selectedCarRef.current;
          const customToUse = me?.customization ?? activeCustomRef.current;
          const upgradesToUse = me?.upgrades ?? activeUpgradesRef.current;
          const startOffset = me?.xOffset ?? 0;
          // Use server-issued multiplayer runToken for this socket.
          const serverRunToken =
            typeof msg.runToken === 'string' && msg.runToken.length > 0 ? msg.runToken : null;
          runTokenSeqRef.current += 1;
          activeRunTokenPromiseRef.current = serverRunToken ? Promise.resolve(serverRunToken) : null;
          lastRunTokenRef.current = serverRunToken;
          engineRef.current?.startMultiplayerRace(
            carToUse,
            activeRoom.trackSeed,
            authUserRef.current?.id ?? 0,
            startOffset,
            activeRoom.players,
            customToUse,
            upgradesToUse,
            activeRoom.gameMode
          );
        } else if (type === 'room:telemetry') {
          const players = msg.players as RemoteRacer[];
          engineRef.current?.updateRemoteRacers(players);
        } else if (type === 'room:feed') {
          const item = msg.item as RaceFeedItem | undefined;
          if (item) {
            setRaceFeed((prev) => [item, ...prev].slice(0, 5));
          }
        } else if (type === 'room:finished') {
          const finishedRoom = msg.room as RoomSnapshot;
          const finalStandings = msg.standings as MultiplayerStanding[];
          setRoom(finishedRoom);
          setStandings(finalStandings);
          engineRef.current?.concludeMultiplayerRace();
          setShowMultiplayer(true);
        } else if (type === 'room:left') {
          setRoom(null);
          setStandings(null);
          setRaceFeed([]);
        }
      };

      ws.onerror = () => {
        if (!closedByEffect) {
          setWsConnected(false);
        }
      };

      ws.onclose = () => {
        if (closedByEffect) return;
        setWsConnected(false);
        if (wsRef.current === ws) {
          wsRef.current = null;
        }
        if (retryAttempt < maxRetries) {
          const delayMs = Math.min(8000, 1000 * Math.pow(2, retryAttempt));
          retryAttempt += 1;
          reconnectTimer = window.setTimeout(connect, delayMs);
        } else {
          setWsError('Could not connect to multiplayer server. Please try again later.');
        }
      };
    };

    connect();

    return () => {
      closedByEffect = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      if (activeSocket) {
        activeSocket.close();
      }
      wsRef.current = null;
    };
  }, [authToken, authUserId]);

  const sendWs = useCallback((payload: unknown) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(payload));
      } catch {
        // ignore transient socket errors during disconnect
      }
    }
  }, []);

  const handleSelectCar = useCallback(
    (id: CarSpecId) => {
      if (!activeUnlockedCars.includes(id)) return;
      setSelectedCar(id);
      setUpgradeError(null);
      setUnlockError(null);
      const spec = getCarSpec(id);
      const custom = customizations[id] ?? spec.defaultCustomization;
      const carUp = activeUpgradesMap[id] ?? DEFAULT_CAR_UPGRADES;
      engineRef.current?.setCarSpec(id, custom, carUp);
      audioRef.current?.unlock();
      audioRef.current?.playUiTick();
      if (room && room.status === 'LOBBY') {
        sendWs({ type: 'room:car', carSpec: id, customization: custom, upgrades: carUp });
      }
    },
    [activeUnlockedCars, customizations, activeUpgradesMap, room, sendWs]
  );

  const handleUnlockCar = useCallback(
    async (carId: CarSpecId) => {
      setUnlockError(null);
      if (activeUnlockedCars.includes(carId)) {
        handleSelectCar(carId);
        return;
      }
      if (authToken) {
        const requestUserId = authUserRef.current?.id ?? null;
        setUnlockingCarId(carId);
        try {
          const res = await apiFetch(`${API_URL}/api/garage/unlock`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${authToken}`,
            },
            body: JSON.stringify({ carSpec: carId }),
          });
          const data = await readJsonResponse<{
            credits?: number;
            garage?: CloudGarageState;
            modeBestScores?: ModeBestScores;
            isGrandmaster?: boolean;
            error?: string;
          }>(res);
          if (!res.ok || !data.garage) {
            if (requestUserId === null || authUserRef.current?.id === requestUserId) {
              setUnlockError(data.error ?? `Could not unlock vehicle (HTTP ${res.status}).`);
            }
            return;
          }
          if (requestUserId !== null && authUserRef.current?.id !== requestUserId) return;
          setAuthUser((prev) =>
            prev && (requestUserId === null || prev.id === requestUserId)
              ? {
                  ...prev,
                  credits: data.credits ?? prev.credits,
                  garage: data.garage,
                  modeBestScores: data.modeBestScores ?? prev.modeBestScores,
                  isGrandmaster:
                    typeof data.isGrandmaster === 'boolean'
                      ? data.isGrandmaster
                      : prev.isGrandmaster,
                }
              : prev
          );
          setSelectedCar(carId);
          const spec = getCarSpec(carId);
          const custom = customizations[carId] ?? spec.defaultCustomization;
          const carUp = data.garage.upgrades[carId] ?? DEFAULT_CAR_UPGRADES;
          engineRef.current?.setCarSpec(carId, custom, carUp);
          audioRef.current?.unlock();
          audioRef.current?.playUiTick();
        } catch {
          setUnlockError('Network error while unlocking vehicle.');
        } finally {
          setUnlockingCarId(null);
        }
      } else {
        const cost = getCarUnlockCost(carId);
        if (guestCareer.stats.credits < cost) {
          setUnlockError(`Need ${cost.toLocaleString()} CR to unlock ${getCarSpec(carId).name}.`);
          return;
        }
        setGuestCareer((prev) => ({
          ...prev,
          stats: { ...prev.stats, credits: prev.stats.credits - cost },
        }));
        setGuestUnlockedCars((prev) => Array.from(new Set([...prev, carId])));
        setSelectedCar(carId);
        const spec = getCarSpec(carId);
        const custom = customizations[carId] ?? spec.defaultCustomization;
        const carUp = guestUpgrades[carId] ?? DEFAULT_CAR_UPGRADES;
        engineRef.current?.setCarSpec(carId, custom, carUp);
        audioRef.current?.unlock();
        audioRef.current?.playUiTick();
      }
    },
    [activeUnlockedCars, authToken, customizations, guestCareer.stats.credits, guestUpgrades, handleSelectCar]
  );

  const handleUpdateCustomization = useCallback(
    (carId: CarSpecId, custom: CarCustomization) => {
      setCustomizations((prev) => ({ ...prev, [carId]: custom }));
      if (carId === selectedCar) {
        engineRef.current?.setCarCustomization(custom);
        if (room && room.status === 'LOBBY') {
          sendWs({
            type: 'room:car',
            carSpec: carId,
            customization: custom,
            upgrades: activeUpgradesRef.current,
          });
        }
      }
    },
    [selectedCar, room, sendWs]
  );

  const handleResetCustomization = useCallback(
    (carId: CarSpecId) => {
      const stock = getCarSpec(carId).defaultCustomization;
      handleUpdateCustomization(carId, stock);
    },
    [handleUpdateCustomization]
  );

  const handlePurchaseUpgrade = useCallback(
    async (carId: CarSpecId, key: UpgradeKey) => {
      setUpgradeError(null);
      if (authToken) {
        const requestUserId = authUserRef.current?.id ?? null;
        setUpgradingKey(key);
        try {
          const res = await apiFetch(`${API_URL}/api/garage/upgrade`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${authToken}`,
            },
            body: JSON.stringify({ carSpec: carId, upgradeKey: key }),
          });
          const data = await readJsonResponse<{
            credits?: number;
            garage?: CloudGarageState;
            error?: string;
          }>(res);
          if (!res.ok || !data.garage) {
            if (requestUserId === null || authUserRef.current?.id === requestUserId) {
              setUpgradeError(data.error ?? `Could not purchase upgrade (HTTP ${res.status}).`);
            }
            return;
          }
          if (requestUserId !== null && authUserRef.current?.id !== requestUserId) return;
          setAuthUser((prev) =>
            prev && (requestUserId === null || prev.id === requestUserId)
              ? {
                  ...prev,
                  credits: data.credits ?? prev.credits,
                  garage: data.garage,
                }
              : prev
          );
          if (carId === selectedCarRef.current) {
            const nextUp = data.garage.upgrades[carId] ?? DEFAULT_CAR_UPGRADES;
            engineRef.current?.setCarUpgrades(nextUp);
            if (room && room.status === 'LOBBY') {
              sendWs({
                type: 'room:car',
                carSpec: carId,
                customization: activeCustomRef.current,
                upgrades: nextUp,
              });
            }
          }
          audioRef.current?.unlock();
          audioRef.current?.playUiTick();
        } catch {
          setUpgradeError('Network error while installing upgrade.');
        } finally {
          setUpgradingKey(null);
        }
      } else {
        const currentUp = guestUpgrades[carId] ?? DEFAULT_CAR_UPGRADES;
        const cost = getNextUpgradeCost(currentUp[key]);
        if (cost === null) return;
        if (guestCareer.stats.credits < cost) {
          setUpgradeError(`Need ${cost} CR to install this stage.`);
          return;
        }
        const nextCarUp: CarUpgrades = { ...currentUp, [key]: currentUp[key] + 1 };
        setGuestCareer((prev) => ({
          ...prev,
          stats: { ...prev.stats, credits: prev.stats.credits - cost },
        }));
        setGuestUpgrades((prev) => ({ ...prev, [carId]: nextCarUp }));
        if (carId === selectedCarRef.current) {
          engineRef.current?.setCarUpgrades(nextCarUp);
        }
        audioRef.current?.unlock();
        audioRef.current?.playUiTick();
      }
    },
    [authToken, guestUpgrades, guestCareer.stats.credits, room, sendWs]
  );

  const handleToggleTilt = useCallback(async () => {
    if (tiltEnabled) {
      setTiltEnabled(false);
      return;
    }
    const devOrient = window.DeviceOrientationEvent as unknown as {
      requestPermission?: () => Promise<'granted' | 'denied'>;
    };
    if (devOrient && typeof devOrient.requestPermission === 'function') {
      try {
        const result = await devOrient.requestPermission();
        if (result === 'granted') {
          setTiltEnabled(true);
        }
      } catch {
        // permission denied or blocked
      }
    } else {
      setTiltEnabled(true);
    }
  }, [tiltEnabled]);

  const handleStartSolo = useCallback(() => {
    if (engineRef.current?.getStatus() === 'PLAYING') return;
    setLastRunSummary(null);
    setLastSettlement(null);
    setScoreSaved(false);
    setScoreError(null);
    setRunTokenWarning(null);
    const currentToken = authTokenRef.current;
    if (currentToken) {
      void requestRunToken(currentToken, selectedCar, soloMode);
    } else {
      runTokenSeqRef.current += 1;
      activeRunTokenPromiseRef.current = null;
      lastRunTokenRef.current = null;
    }
    engineRef.current?.setGhostState(ghostEnabled, ghostReplay);
    engineRef.current?.startNewGame(selectedCar, activeCustom, soloMode, activeUpgrades);
  }, [selectedCar, activeCustom, soloMode, activeUpgrades, ghostEnabled, ghostReplay, requestRunToken]);

  const handleToggleMute = useCallback(() => {
    if (!audioRef.current) return;
    audioRef.current.unlock();
    setIsMuted(audioRef.current.toggleMute());
  }, []);

  const handleOpenMultiplayer = useCallback(() => {
    if (!authUser) {
      setAuthContextMsg('Sign in or create a free account to race friends or join Public Quick Match.');
      setPostAuthIntent('multiplayer');
      setShowAuthModal(true);
      return;
    }
    setWsError(null);
    setShowMultiplayer(true);
  }, [authUser]);

  const handleAuthenticated = useCallback(
    (token: string, user: AuthUser) => {
      didManualAuthRef.current = true;
      setAuthChecked(true);
      clearLegacyStoredSessionId();
      runTokenSeqRef.current += 1;
      activeRunTokenPromiseRef.current = null;
      lastRunTokenRef.current = null;
      setAuthToken(token);
      setAuthUser(user);
      setShowAuthModal(false);
      setAuthContextMsg(null);
      setUpgradeError(null);
      setUnlockError(null);
      engineRef.current?.setPersistLocalHighScore(false);
      if (typeof user.stats?.bestScore === 'number') {
        engineRef.current?.setHighScore(user.stats.bestScore);
      }
      applyAccountGarageAndSettings(user);

      if (postAuthIntent === 'save_score' && lastRunSummary) {
        setScoreSaved(false);
        setScoreError(
          'Signed in! Runs started as a guest cannot be posted retroactively — start a new run to rank on the leaderboard.'
        );
      } else if (postAuthIntent === 'multiplayer') {
        setShowMultiplayer(true);
      } else if (postAuthIntent === 'leaderboard') {
        setShowLeaderboard(true);
      }
      setPostAuthIntent(null);
    },
    [postAuthIntent, lastRunSummary, applyAccountGarageAndSettings]
  );

  const handleSignOut = useCallback(() => {
    didManualAuthRef.current = true;
    const currentToken = authTokenRef.current;
    clearLegacyStoredSessionId();
    void apiFetch(`${API_URL}/api/auth/logout`, {
      method: 'POST',
      headers: currentToken ? { Authorization: `Bearer ${currentToken}` } : undefined,
    }).catch(() => {
      // Ignore network errors while clearing local session state
    });
    runTokenSeqRef.current += 1;
    activeRunTokenPromiseRef.current = null;
    lastRunTokenRef.current = null;
    setAuthToken(null);
    setAuthUser(null);
    setWsError(null);
    setRoom(null);
    setStandings(null);
    setRaceFeed([]);
    setLastRunSummary(null);
    setScoreSaved(false);
    setScoreError(null);
    setUpgradeError(null);
    setUnlockError(null);
    setLastSettlement(null);
    skipNextCloudSyncRef.current = true;
    lastSyncedGarageJsonRef.current = '';
    skipNextSettingsSyncRef.current = true;
    lastSyncedSettingsJsonRef.current = '';
    setShowMultiplayer(false);

    // Reset settings and restore guest garage/high score.
    const defaults = getDefaultSettings(detectMobileHardware());
    setSoloMode(defaults.soloMode);
    setIsMuted(defaults.isMuted);
    setAutoAccelerate(defaults.autoAccelerate);
    setTiltEnabled(defaults.tiltEnabled);
    setHapticsEnabled(defaults.hapticsEnabled);
    setGhostEnabled(defaults.ghostEnabled);
    setGhostReplay(null);

    const guestGarage = loadLocalGarageState();
    setSelectedCar(guestGarage.selectedCar);
    setCustomizations(guestGarage.customizations);
    setGuestUpgrades(guestGarage.upgrades);
    setGuestUnlockedCars(guestGarage.unlockedCars);
    engineRef.current?.setPersistLocalHighScore(true);
    engineRef.current?.loadLocalHighScore();
  }, []);

  const handleRetrySaveScore = useCallback(() => {
    if (!authToken || !lastRunSummary || scoreSaved) return;
    const runToken = lastRunTokenRef.current;
    if (!runToken) {
      setScoreError('Could not verify this run with the server. Start a new run to save your score.');
      return;
    }
    const uid = authUserRef.current?.id;
    void (async () => {
      if (!lastSettlement) {
        await settleRunOnServer(authToken, lastRunSummary, runToken, uid);
      }
      await submitScoreToServer(authToken, lastRunSummary, runToken, uid);
    })();
  }, [authToken, lastRunSummary, lastSettlement, scoreSaved, settleRunOnServer, submitScoreToServer]);

  const handleQuickMatch = useCallback(
    (mode: SoloGameMode) => {
      setWsError(null);
      sendWs({
        type: 'room:quick_match',
        carSpec: selectedCar,
        customization: activeCustom,
        upgrades: activeUpgrades,
        gameMode: mode,
      });
    },
    [sendWs, selectedCar, activeCustom, activeUpgrades]
  );

  const handleCreateRoom = useCallback(
    (mode: SoloGameMode) => {
      setWsError(null);
      sendWs({
        type: 'room:create',
        carSpec: selectedCar,
        customization: activeCustom,
        upgrades: activeUpgrades,
        gameMode: mode,
      });
    },
    [sendWs, selectedCar, activeCustom, activeUpgrades]
  );

  const handleJoinRoom = useCallback(
    (code: string) => {
      setWsError(null);
      sendWs({
        type: 'room:join',
        code,
        carSpec: selectedCar,
        customization: activeCustom,
        upgrades: activeUpgrades,
      });
    },
    [sendWs, selectedCar, activeCustom, activeUpgrades]
  );

  const handleChangeRoomMode = useCallback(
    (mode: SoloGameMode) => {
      sendWs({ type: 'room:mode', gameMode: mode });
    },
    [sendWs]
  );

  const handleLeaveRoom = useCallback(() => {
    runTokenSeqRef.current += 1;
    activeRunTokenPromiseRef.current = null;
    lastRunTokenRef.current = null;
    sendWs({ type: 'room:leave' });
    setRoom(null);
    setStandings(null);
    setRaceFeed([]);
    setShowMultiplayer(false);
    if (engineRef.current && engineRef.current.getStatus() !== 'TITLE') {
      engineRef.current.returnToTitle();
    }
  }, [sendWs]);

  const handleMainMenu = useCallback(() => {
    if (hud.isMultiplayer) {
      handleLeaveRoom();
    } else {
      engineRef.current?.returnToTitle();
    }
  }, [hud.isMultiplayer, handleLeaveRoom]);

  const handleTouchInput = useCallback((partial: Partial<InputState>) => {
    engineRef.current?.setInput(partial);
  }, []);

  const activeClassLabel = CAR_CLASSES.find((c) => c.id === activeSpec.carClass)?.label ?? '';
  const completedMissionCount = activeMissions.filter((m) => m.completed).length;

  return (
    <main className="relative w-screen h-[100dvh] overflow-hidden bg-[#0c0e12]">
      {/* Isolated 60fps Canvas Container */}
      <div className="absolute inset-0">
        <canvas ref={canvasRef} className="block w-full h-full" />
      </div>

      {/* Title screen */}
      {hud.status === 'TITLE' && (
        <div className="fixed inset-0 z-10 flex flex-col justify-between p-4 sm:p-8 lg:p-12 pt-safe pb-safe bg-gradient-to-r from-[#090b10]/94 via-[#090b10]/74 to-[#090b10]/25 overflow-y-auto">
          {/* Top Utility Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 shrink-0">
            <div className="flex flex-wrap items-center gap-2.5 text-xs font-medium tracking-[0.14em] text-[#cbd5e1] uppercase">
              {hud.highScore > 0 ? (
                <span>
                  Best · <strong className="font-mono-num text-[#f59e0b]">{hud.highScore.toLocaleString()}</strong>
                </span>
              ) : (
                <span>{CAR_SPECS.length} Vehicles · 4 Biomes</span>
              )}
              <span className="text-white/25">·</span>
              <span style={{ color: rankInfo.current.color }} className="font-semibold">
                {rankInfo.current.title}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setShowMissions(true)}
                className="min-h-[44px] px-3.5 border border-white/15 bg-[#101319]/90 hover:border-white/35 text-xs font-semibold text-[#f5f2eb] flex items-center gap-2 cursor-pointer whitespace-nowrap"
              >
                <Target className="w-4 h-4 text-[#e63946]" />
                <span>Missions ({completedMissionCount}/{activeMissions.length})</span>
                <span className="font-mono-num text-[#f59e0b] flex items-center gap-1">
                  <Coins className="w-3.5 h-3.5" />
                  {activeCredits.toLocaleString()}
                </span>
              </button>

              <button
                type="button"
                onClick={() => setShowLeaderboard(true)}
                className="min-h-[44px] px-3.5 border border-white/15 bg-[#101319]/90 hover:border-white/35 text-xs font-semibold text-[#f5f2eb] flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
              >
                <Trophy className="w-4 h-4 text-[#f59e0b]" />
                <span>Leaderboard</span>
              </button>

              {authUser ? (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setShowProfileModal(true)}
                    title="Edit profile"
                    aria-label="Edit profile"
                    className="min-h-[44px] px-3 border border-white/15 bg-[#171c26] hover:border-white/35 text-xs font-semibold text-[#f5f2eb] flex items-center gap-2 cursor-pointer whitespace-nowrap"
                  >
                    <DriverAvatar avatar={authUser.avatar} username={authUser.username} sizeClass="w-6 h-6" />
                    <DriverIdentity username={authUser.username} isFounder={authUser.isFounder} compact />
                    <Pencil className="w-3 h-3 text-[#94a3b8] shrink-0" />
                  </button>
                  <button
                    type="button"
                    onClick={handleSignOut}
                    aria-label="Sign out"
                    title="Sign out"
                    className="min-h-[44px] min-w-[44px] flex items-center justify-center border border-white/15 bg-[#101319]/90 text-[#cbd5e1] hover:text-white cursor-pointer"
                  >
                    <LogOut className="w-4 h-4" />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setAuthContextMsg(null);
                    setPostAuthIntent(null);
                    setShowAuthModal(true);
                  }}
                  className="min-h-[44px] px-3.5 border border-white/15 bg-[#101319]/90 hover:border-white/35 text-xs font-semibold text-[#f5f2eb] flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                >
                  <User className="w-4 h-4 text-[#cbd5e1]" />
                  <span>Sign In</span>
                </button>
              )}

              <button
                type="button"
                onClick={handleToggleMute}
                aria-label={isMuted ? 'Unmute audio' : 'Mute audio'}
                className="min-h-[44px] min-w-[44px] flex items-center justify-center border border-white/15 bg-[#101319]/90 text-[#f5f2eb] hover:border-white/35 transition-colors cursor-pointer"
              >
                {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              </button>

              <button
                type="button"
                onClick={() => setShowHelpModal(true)}
                aria-label="How to play"
                title="How to play"
                className="min-h-[44px] min-w-[44px] flex items-center justify-center border border-white/15 bg-[#101319]/90 text-[#f59e0b] hover:border-white/35 transition-colors cursor-pointer"
              >
                <HelpCircle className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Center Showcase Stage */}
          <div className="w-full max-w-2xl flex flex-col gap-4 sm:gap-5 my-auto py-3">
            <TitleLogo />

            {/* Active Vehicle Garage Showcase Card */}
            <div className="bg-[#10131a]/92 border border-white/15 p-4 sm:p-5 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-4">
              {/* Spotlight SVG */}
              <div className="flex items-center justify-center bg-[#090b10]/70 border border-white/10 px-4 py-2.5 sm:w-56 shrink-0">
                <CarSpotlightSvg
                  spec={activeSpec}
                  customization={activeCustom}
                  className="w-full max-w-[200px] h-auto"
                />
              </div>

              {/* Specs & Garage Trigger */}
              <div className="flex-1 flex flex-col justify-between gap-3 min-w-0">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <span className="text-[10px] font-semibold tracking-[0.16em] text-[#f59e0b] uppercase">
                      {activeClassLabel}
                    </span>
                    <h2 className="font-display text-2xl sm:text-3xl font-extrabold italic text-[#f5f2eb] leading-none mt-0.5 truncate">
                      {activeSpec.name}
                    </h2>
                    <p className="text-xs text-[#94a3b8] mt-1 truncate">{activeSpec.tagline}</p>
                  </div>
                  <span className="font-mono-num text-sm font-bold text-[#f5f2eb] shrink-0">
                    {getEffectiveMaxSpeedKmh(effectiveSpec.maxSpeedKmh, activeCustom)}{' '}
                    <span className="text-[10px] text-[#94a3b8]">KM/H</span>
                  </span>
                </div>

                {/* Compact Stat Bars */}
                <div className="grid grid-cols-3 gap-3 text-[10px] text-[#94a3b8]">
                  <div className="flex flex-col gap-1">
                    <span>SPD</span>
                    <div className="flex gap-0.5">
                      {[1, 2, 3, 4, 5].map((n) => (
                        <span
                          key={n}
                          className={`flex-1 h-1.5 ${n <= effectiveSpec.speedRating ? 'bg-[#f5f2eb]' : 'bg-white/15'}`}
                        />
                      ))}
                    </div>
                  </div>
                  <div className="flex flex-col gap-1">
                    <span>HDL</span>
                    <div className="flex gap-0.5">
                      {[1, 2, 3, 4, 5].map((n) => (
                        <span
                          key={n}
                          className={`flex-1 h-1.5 ${n <= effectiveSpec.handlingRating ? 'bg-[#f59e0b]' : 'bg-white/15'}`}
                        />
                      ))}
                    </div>
                  </div>
                  <div className="flex flex-col gap-1">
                    <span>ARM ({effectiveSpec.maxArmor})</span>
                    <div className="flex gap-0.5">
                      {[1, 2, 3, 4, 5].map((n) => (
                        <span
                          key={n}
                          className={`flex-1 h-1.5 ${n <= effectiveSpec.armorRating ? 'bg-[#e63946]' : 'bg-white/15'}`}
                        />
                      ))}
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-3 pt-1">
                  <div className="flex items-center gap-2 text-[11px] text-[#cbd5e1]">
                    <span
                      className="w-3.5 h-3.5 border border-white/30 inline-block shrink-0"
                      style={{ backgroundColor: activeCustom.paintColor }}
                    />
                    <span className="truncate">Custom Livery</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setUpgradeError(null);
                      setShowGarage(true);
                    }}
                    className="min-h-[42px] px-4 bg-[#1b202b] hover:bg-[#252d3d] border border-white/20 text-xs font-semibold text-[#f5f2eb] flex items-center gap-2 cursor-pointer whitespace-nowrap"
                  >
                    <Wrench className="w-3.5 h-3.5 text-[#f59e0b]" />
                    <span>Garage &amp; Tune</span>
                  </button>
                </div>
              </div>
            </div>

            {/* Mode Selector (Classic + 3 Additional Modes) */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 p-1 bg-[#10131a]/92 border border-white/15">
              {SOLO_GAME_MODES.map((m) => {
                const active = soloMode === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => setSoloMode(m.id)}
                    className={`px-2.5 py-2 text-left border transition-colors cursor-pointer ${
                      active
                        ? 'bg-[#e63946] border-[#e63946] text-[#f5f2eb]'
                        : 'bg-[#090b10]/60 border-transparent hover:border-white/15 text-[#cbd5e1]'
                    }`}
                  >
                    <div className="text-xs font-bold tracking-wide leading-tight">{m.label}</div>
                    <div
                      className={`text-[10px] mt-0.5 truncate ${
                        active ? 'text-white/85' : 'text-[#94a3b8]'
                      }`}
                    >
                      {m.shortNote}
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Primary CTAs + Optional Ghost Rival Toggle */}
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={handleStartSolo}
                className="flex-1 sm:flex-none min-h-[48px] px-7 bg-[#e63946] hover:bg-[#dc2626] text-[#f5f2eb] font-display text-xl font-bold tracking-[0.08em] uppercase flex items-center justify-center gap-2.5 transition-colors cursor-pointer whitespace-nowrap"
              >
                <Play className="w-4 h-4 fill-current" />
                <span>Start Solo</span>
              </button>
              <button
                type="button"
                onClick={handleOpenMultiplayer}
                className="flex-1 sm:flex-none min-h-[48px] px-6 bg-[#171c26] hover:bg-[#222938] border border-white/20 text-[#f5f2eb] font-display text-xl font-bold tracking-[0.06em] uppercase flex items-center justify-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
              >
                <Users className="w-4 h-4 text-[#f59e0b]" />
                <span>Multiplayer</span>
              </button>
              <button
                type="button"
                onClick={() => setGhostEnabled((v) => !v)}
                className={`min-h-[48px] px-4 border text-xs font-semibold flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap ${
                  ghostEnabled
                    ? 'bg-[#38bdf8]/15 border-[#38bdf8]/60 text-[#bae6fd]'
                    : 'bg-[#101319]/90 border-white/15 text-[#94a3b8] hover:text-[#f5f2eb]'
                }`}
              >
                <Ghost className="w-4 h-4 text-[#38bdf8]" />
                <span>
                  {!ghostEnabled
                    ? 'Ghost: Off'
                    : ghostLoading
                      ? 'Loading Ghost...'
                      : ghostReplay
                        ? `Ghost: @${ghostReplay.username}`
                        : 'Ghost: Ready'}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {runTokenWarning && !hud.isMultiplayer && (hud.status === 'PLAYING' || hud.status === 'PAUSED') && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-4 left-1/2 -translate-x-1/2 z-30 max-w-md px-3.5 py-2 bg-[#12151d]/95 border border-[#f59e0b]/50 text-[#fde68a] text-xs font-medium text-center pointer-events-none"
        >
          {runTokenWarning}
        </div>
      )}

      {/* Active HUD & Solo Modals */}
      <GameHUD
        hud={hud}
        isMobileMode={isMobileMode}
        autoAccelerate={autoAccelerate}
        tiltEnabled={tiltEnabled}
        hapticsEnabled={hapticsEnabled}
        authUser={authUser}
        scoreSaved={scoreSaved}
        scoreError={scoreError}
        lastSettlement={lastSettlement}
        raceFeed={raceFeed}
        isMuted={isMuted}
        onToggleMute={handleToggleMute}
        onToggleAutoAccelerate={() => setAutoAccelerate((v) => !v)}
        onToggleTilt={handleToggleTilt}
        onToggleHaptics={() => setHapticsEnabled((v) => !v)}
        onPause={() => engineRef.current?.pauseGame()}
        onResume={() => engineRef.current?.resumeGame()}
        onRestart={handleStartSolo}
        onMainMenu={handleMainMenu}
        onOpenLeaderboard={() => setShowLeaderboard(true)}
        onRetrySaveScore={handleRetrySaveScore}
        onOpenAuthForScore={() => {
          setAuthContextMsg('Sign in or create an account to save future runs to the global leaderboard.');
          setPostAuthIntent('save_score');
          setShowAuthModal(true);
        }}
        onOpenHelp={() => {
          if (engineRef.current?.getStatus() === 'PLAYING') {
            engineRef.current.pauseGame();
          }
          setShowHelpModal(true);
        }}
        onTouchInput={handleTouchInput}
      />

      {/* Garage, Performance Tuning & Customizer Drawer */}
      {showGarage && (
        <GarageDrawer
          selectedCar={selectedCar}
          unlockedCars={activeUnlockedCars}
          customizations={customizations}
          upgrades={activeUpgradesMap}
          credits={activeCredits}
          upgradingKey={upgradingKey}
          upgradeError={upgradeError}
          unlockingCarId={unlockingCarId}
          unlockError={unlockError}
          onSelectCar={handleSelectCar}
          onUnlockCar={handleUnlockCar}
          onUpdateCustomization={handleUpdateCustomization}
          onResetCustomization={handleResetCustomization}
          onPurchaseUpgrade={handlePurchaseUpgrade}
          onClose={() => setShowGarage(false)}
        />
      )}

      {/* Missions & Driver Career Modal */}
      {showMissions && (
        <MissionsCareerModal
          credits={activeCredits}
          careerXp={activeCareerXp}
          stats={activeStats}
          missions={activeMissions}
          isGrandmaster={activeIsGrandmaster}
          unlockedCount={activeUnlockedCars.length}
          totalCars={CAR_SPECS.length}
          modeBestScores={activeModeBestScores}
          isGuest={!authUser}
          onOpenAuth={() => {
            setShowMissions(false);
            setAuthContextMsg('Sign in or create an account to save credits & upgrades to the cloud.');
            setPostAuthIntent(null);
            setShowAuthModal(true);
          }}
          onClose={() => setShowMissions(false)}
        />
      )}

      {/* Account Sign-In / Register Modal */}
      {showAuthModal && (
        <AuthModal
          contextMessage={authContextMsg}
          guestGarage={authUser ? undefined : loadLocalGarageState()}
          onClose={() => {
            setShowAuthModal(false);
            setAuthContextMsg(null);
            setPostAuthIntent(null);
            if (pendingInviteCodeRef.current) {
              pendingInviteCodeRef.current = null;
              setPendingInviteCode(null);
              window.history.replaceState({}, '', window.location.pathname);
            }
          }}
          onAuthenticated={handleAuthenticated}
        />
      )}

      {/* Edit Profile Modal */}
      {showProfileModal && authUser && authToken && (
        <ProfileModal
          authToken={authToken}
          authUser={authUser}
          onClose={() => setShowProfileModal(false)}
          onUpdated={(nextToken, nextUser) => {
            clearLegacyStoredSessionId();
            setAuthToken(nextToken);
            setAuthUser((prev) => (prev && prev.id === nextUser.id ? nextUser : prev));
            setShowProfileModal(false);
          }}
        />
      )}

      {/* Global Leaderboard Modal */}
      {showLeaderboard && (
        <LeaderboardModal
          authToken={authToken}
          authUser={authUser}
          initialModeFilter={hud.status === 'GAME_OVER' ? soloMode : 'all'}
          refreshKey={scoreSaveVersion}
          onClose={() => setShowLeaderboard(false)}
          onOpenAuth={() => {
            setShowLeaderboard(false);
            setAuthContextMsg('Sign in or create an account to post your scores.');
            setPostAuthIntent('leaderboard');
            setShowAuthModal(true);
          }}
        />
      )}

      {/* Multiplayer Hub / Lobby / Countdown / Podium Modal */}
      {showMultiplayer && authUser && (
        <MultiplayerModal
          authUser={authUser}
          selectedCar={selectedCar}
          activeCustomization={activeCustom}
          activeUpgrades={activeUpgrades}
          selectedQuickMode={mpQuickMode}
          room={room}
          standings={standings}
          lastSettlement={lastSettlement}
          wsError={wsError}
          wsConnected={wsConnected}
          onSelectQuickMode={setMpQuickMode}
          onQuickMatch={handleQuickMatch}
          onCreateRoom={handleCreateRoom}
          onJoinRoom={handleJoinRoom}
          onChangeRoomMode={handleChangeRoomMode}
          onLeaveRoom={handleLeaveRoom}
          onOpenGarage={() => {
            setUpgradeError(null);
            setShowGarage(true);
          }}
          onToggleReady={() => sendWs({ type: 'room:ready' })}
          onStartRace={() => sendWs({ type: 'room:start' })}
          onRematch={() => sendWs({ type: 'room:rematch' })}
          onClose={() => setShowMultiplayer(false)}
        />
      )}

      {/* How To Play Modal */}
      {showHelpModal && <HowToPlayModal onClose={() => setShowHelpModal(false)} />}
    </main>
  );
}
