import { useCallback, useEffect, useRef } from 'react';
import { API_URL, apiFetch, readJsonResponse } from '../api';
import type { RunSummary } from '../game/engine';
import {
  AuthUser,
  CAR_SPECS,
  CarCustomization,
  CarSpecId,
  CarUpgrades,
  CloudGarageState,
  DEFAULT_CAR_UPGRADES,
  EMPTY_MODE_BEST_SCORES,
  MISSION_CATALOG,
  ModeBestScores,
  RunSettlementResult,
  STARTER_CAR_IDS,
  UpgradeKey,
  UserSettings,
  computeRunRewards,
  getCarSpec,
  getCarUnlockCost,
  getDailyPeriodKey,
  getNextUpgradeCost,
  getWeeklyPeriodKey,
} from '../game/types';
import {
  GARAGE_STORAGE_KEY,
  GUEST_CAREER_KEY,
  type GuestCareerState,
  type GuestMissionEntry,
  buildGuestMissionsView,
  clearLegacyStoredSessionId,
  computeDerivedGarageState,
  detectMobileHardware,
  getAudioRuntime,
  getEngineRuntime,
  loadGuestCareerState,
  loadLocalGarageState,
  syncLobbyCarState,
  useGameStore,
} from '../store/useGameStore';

export {
  buildGuestMissionsView,
  clearLegacyStoredSessionId,
  detectMobileHardware,
  loadGuestCareerState,
  loadLocalGarageState,
};
export type { GuestCareerState, GuestMissionEntry };

export function getDefaultSettings(mobileMode: boolean): UserSettings {
  return {
    soloMode: 'classic',
    isMuted: false,
    autoAccelerate: mobileMode,
    tiltEnabled: false,
    hapticsEnabled: true,
    ghostEnabled: false,
  };
}

export function settleGuestRunState(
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
  const nextStats = {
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

export function useAuthAndGarage() {
  const skipNextCloudSyncRef = useRef(false);
  const lastSyncedGarageJsonRef = useRef('');
  const skipNextSettingsSyncRef = useRef(false);
  const lastSyncedSettingsJsonRef = useRef('');
  const didManualAuthRef = useRef(false);

  const hudStatus = useGameStore((s) => s.hud.status);
  const selectedCar = useGameStore((s) => s.selectedCar);
  const customizations = useGameStore((s) => s.customizations);
  const guestUpgrades = useGameStore((s) => s.guestUpgrades);
  const guestUnlockedCars = useGameStore((s) => s.guestUnlockedCars);
  const guestCareer = useGameStore((s) => s.guestCareer);
  const soloMode = useGameStore((s) => s.soloMode);
  const isMuted = useGameStore((s) => s.isMuted);
  const isMobileMode = useGameStore((s) => s.isMobileMode);
  const autoAccelerate = useGameStore((s) => s.autoAccelerate);
  const tiltEnabled = useGameStore((s) => s.tiltEnabled);
  const hapticsEnabled = useGameStore((s) => s.hapticsEnabled);
  const ghostEnabled = useGameStore((s) => s.ghostEnabled);
  const authToken = useGameStore((s) => s.authToken);
  const authUser = useGameStore((s) => s.authUser);
  const authChecked = useGameStore((s) => s.authChecked);
  const upgradingKey = useGameStore((s) => s.upgradingKey);
  const upgradeError = useGameStore((s) => s.upgradeError);
  const unlockingCarId = useGameStore((s) => s.unlockingCarId);
  const unlockError = useGameStore((s) => s.unlockError);

  const setSelectedCar = useGameStore((s) => s.setSelectedCar);
  const setCustomizations = useGameStore((s) => s.setCustomizations);
  const setGuestUpgrades = useGameStore((s) => s.setGuestUpgrades);
  const setGuestUnlockedCars = useGameStore((s) => s.setGuestUnlockedCars);
  const setGuestCareer = useGameStore((s) => s.setGuestCareer);
  const setSoloMode = useGameStore((s) => s.setSoloMode);
  const setIsMuted = useGameStore((s) => s.setIsMuted);
  const setIsMobileMode = useGameStore((s) => s.setIsMobileMode);
  const setAutoAccelerate = useGameStore((s) => s.setAutoAccelerate);
  const setTiltEnabled = useGameStore((s) => s.setTiltEnabled);
  const setHapticsEnabled = useGameStore((s) => s.setHapticsEnabled);
  const setGhostEnabled = useGameStore((s) => s.setGhostEnabled);
  const setAuthToken = useGameStore((s) => s.setAuthToken);
  const setAuthUser = useGameStore((s) => s.setAuthUser);
  const setAuthChecked = useGameStore((s) => s.setAuthChecked);
  const setUpgradingKey = useGameStore((s) => s.setUpgradingKey);
  const setUpgradeError = useGameStore((s) => s.setUpgradeError);
  const setUnlockingCarId = useGameStore((s) => s.setUnlockingCarId);
  const setUnlockError = useGameStore((s) => s.setUnlockError);

  const authUserId = authUser?.id ?? null;

  const derived = computeDerivedGarageState({
    authUser,
    selectedCar,
    customizations,
    guestUpgrades,
    guestUnlockedCars,
    guestCareer,
  });

  const applyAccountGarageAndSettings = useCallback((user: AuthUser) => {
    const store = useGameStore.getState();
    skipNextCloudSyncRef.current = true;
    if (user.garage) {
      lastSyncedGarageJsonRef.current = JSON.stringify({
        selectedCar: user.garage.selectedCar,
        customizations: user.garage.customizations,
      });
      store.setSelectedCar(user.garage.selectedCar);
      store.setCustomizations(user.garage.customizations);
    } else {
      lastSyncedGarageJsonRef.current = JSON.stringify({
        selectedCar: 'apex',
        customizations: {},
      });
      store.setSelectedCar('apex');
      store.setCustomizations({});
    }

    skipNextSettingsSyncRef.current = true;
    const nextSettings = user.settings ?? getDefaultSettings(detectMobileHardware());
    lastSyncedSettingsJsonRef.current = JSON.stringify(nextSettings);
    store.setSoloMode(nextSettings.soloMode);
    store.setIsMuted(nextSettings.isMuted);
    store.setAutoAccelerate(nextSettings.autoAccelerate);
    store.setTiltEnabled(nextSettings.tiltEnabled);
    store.setHapticsEnabled(nextSettings.hapticsEnabled);
    store.setGhostEnabled(nextSettings.ghostEnabled);
    if (!nextSettings.ghostEnabled) {
      store.setGhostReplay(null);
    }
  }, []);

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

  const authBestScore = authUser?.stats?.bestScore;
  useEffect(() => {
    const engine = getEngineRuntime();
    engine?.setPersistLocalHighScore(!authUserId);
    if (authUserId && typeof authBestScore === 'number') {
      engine?.setHighScore(authBestScore);
    }
  }, [authUserId, authBestScore]);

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
        const store = useGameStore.getState();
        store.setAuthToken(data.token);
        store.setAuthUser(data.user);
        applyAccountGarageAndSettings(data.user);
      } catch {
        // Offline or unreachable server; stay as guest
      } finally {
        if (!cancelled) {
          useGameStore.getState().setAuthChecked(true);
        }
      }
    };
    void restoreSession();
    return () => {
      cancelled = true;
    };
  }, [applyAccountGarageAndSettings]);

  useEffect(() => {
    const syncHardware = () => {
      setIsMobileMode(detectMobileHardware());
      getEngineRuntime()?.resize();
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
  }, [setIsMobileMode]);

  useEffect(() => {
    getEngineRuntime()?.setMobileMode(isMobileMode);
  }, [isMobileMode]);

  useEffect(() => {
    getEngineRuntime()?.setAutoAccelerate(autoAccelerate);
  }, [autoAccelerate]);

  useEffect(() => {
    getEngineRuntime()?.setHapticsEnabled(hapticsEnabled);
  }, [hapticsEnabled]);

  useEffect(() => {
    getAudioRuntime()?.setMuted(isMuted);
  }, [isMuted]);

  useEffect(() => {
    if (!tiltEnabled || !isMobileMode || hudStatus !== 'PLAYING') {
      getEngineRuntime()?.setInput({ tiltSteer: 0 });
      return;
    }

    const handleOrientation = (event: DeviceOrientationEvent) => {
      const isLandscape = window.innerWidth > window.innerHeight;
      const rawDeg = isLandscape ? event.beta ?? 0 : event.gamma ?? 0;
      const deadzone = 4;
      const maxTilt = 28;
      if (Math.abs(rawDeg) < deadzone) {
        getEngineRuntime()?.setInput({ tiltSteer: 0 });
        return;
      }
      const signed = rawDeg > 0 ? rawDeg - deadzone : rawDeg + deadzone;
      const normalized = Math.max(-1, Math.min(1, signed / (maxTilt - deadzone)));
      getEngineRuntime()?.setInput({ tiltSteer: normalized });
    };

    window.addEventListener('deviceorientation', handleOrientation);
    return () => {
      window.removeEventListener('deviceorientation', handleOrientation);
      getEngineRuntime()?.setInput({ tiltSteer: 0 });
    };
  }, [tiltEnabled, isMobileMode, hudStatus]);

  useEffect(() => {
    getEngineRuntime()?.setCarSpec(selectedCar, derived.activeCustom, derived.activeUpgrades);
  }, [selectedCar, derived.activeCustom, derived.activeUpgrades]);

  const handleSelectCar = useCallback((id: CarSpecId) => {
    const state = useGameStore.getState();
    const { activeUnlockedCars, activeUpgradesMap } = computeDerivedGarageState(state);
    if (!activeUnlockedCars.includes(id)) return;
    state.setSelectedCar(id);
    state.setUpgradeError(null);
    state.setUnlockError(null);
    const spec = getCarSpec(id);
    const custom = state.customizations[id] ?? spec.defaultCustomization;
    const carUp = activeUpgradesMap[id] ?? DEFAULT_CAR_UPGRADES;
    getEngineRuntime()?.setCarSpec(id, custom, carUp);
    const audio = getAudioRuntime();
    audio?.unlock();
    audio?.playUiTick();
    syncLobbyCarState(id, custom, carUp);
  }, []);

  const handleUnlockCar = useCallback(async (carId: CarSpecId) => {
    const state = useGameStore.getState();
    state.setUnlockError(null);
    const { activeUnlockedCars } = computeDerivedGarageState(state);
    if (activeUnlockedCars.includes(carId)) {
      handleSelectCar(carId);
      return;
    }

    if (state.authToken) {
      const requestUserId = state.authUser?.id ?? null;
      state.setUnlockingCarId(carId);
      try {
        const res = await apiFetch(`${API_URL}/api/garage/unlock`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${state.authToken}`,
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
        const latest = useGameStore.getState();
        if (!res.ok || !data.garage) {
          if (requestUserId === null || latest.authUser?.id === requestUserId) {
            latest.setUnlockError(data.error ?? `Could not unlock vehicle (HTTP ${res.status}).`);
          }
          return;
        }
        if (requestUserId !== null && latest.authUser?.id !== requestUserId) return;
        latest.setAuthUser((prev) =>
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
        latest.setSelectedCar(carId);
        const spec = getCarSpec(carId);
        const custom = latest.customizations[carId] ?? spec.defaultCustomization;
        const carUp = data.garage.upgrades[carId] ?? DEFAULT_CAR_UPGRADES;
        getEngineRuntime()?.setCarSpec(carId, custom, carUp);
        const audio = getAudioRuntime();
        audio?.unlock();
        audio?.playUiTick();
        syncLobbyCarState(carId, custom, carUp);
      } catch {
        useGameStore.getState().setUnlockError('Network error while unlocking vehicle.');
      } finally {
        useGameStore.getState().setUnlockingCarId(null);
      }
    } else {
      const cost = getCarUnlockCost(carId);
      if (state.guestCareer.stats.credits < cost) {
        state.setUnlockError(`Need ${cost.toLocaleString()} CR to unlock ${getCarSpec(carId).name}.`);
        return;
      }
      state.setGuestCareer((prev) => ({
        ...prev,
        stats: { ...prev.stats, credits: prev.stats.credits - cost },
      }));
      state.setGuestUnlockedCars((prev) => Array.from(new Set([...prev, carId])));
      state.setSelectedCar(carId);
      const spec = getCarSpec(carId);
      const custom = state.customizations[carId] ?? spec.defaultCustomization;
      const carUp = state.guestUpgrades[carId] ?? DEFAULT_CAR_UPGRADES;
      getEngineRuntime()?.setCarSpec(carId, custom, carUp);
      const audio = getAudioRuntime();
      audio?.unlock();
      audio?.playUiTick();
    }
  }, [handleSelectCar]);

  const handleUpdateCustomization = useCallback((carId: CarSpecId, custom: CarCustomization) => {
    const state = useGameStore.getState();
    state.setCustomizations((prev) => ({ ...prev, [carId]: custom }));
    if (carId === state.selectedCar) {
      getEngineRuntime()?.setCarCustomization(custom);
      const { activeUpgrades } = computeDerivedGarageState(state);
      syncLobbyCarState(carId, custom, activeUpgrades);
    }
  }, []);

  const handleResetCustomization = useCallback(
    (carId: CarSpecId) => {
      const stock = getCarSpec(carId).defaultCustomization;
      handleUpdateCustomization(carId, stock);
    },
    [handleUpdateCustomization]
  );

  const handlePurchaseUpgrade = useCallback(async (carId: CarSpecId, key: UpgradeKey) => {
    const state = useGameStore.getState();
    state.setUpgradeError(null);
    if (state.authToken) {
      const requestUserId = state.authUser?.id ?? null;
      state.setUpgradingKey(key);
      try {
        const res = await apiFetch(`${API_URL}/api/garage/upgrade`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${state.authToken}`,
          },
          body: JSON.stringify({ carSpec: carId, upgradeKey: key }),
        });
        const data = await readJsonResponse<{
          credits?: number;
          garage?: CloudGarageState;
          error?: string;
        }>(res);
        const latest = useGameStore.getState();
        if (!res.ok || !data.garage) {
          if (requestUserId === null || latest.authUser?.id === requestUserId) {
            latest.setUpgradeError(data.error ?? `Could not purchase upgrade (HTTP ${res.status}).`);
          }
          return;
        }
        if (requestUserId !== null && latest.authUser?.id !== requestUserId) return;
        latest.setAuthUser((prev) =>
          prev && (requestUserId === null || prev.id === requestUserId)
            ? {
                ...prev,
                credits: data.credits ?? prev.credits,
                garage: data.garage,
              }
            : prev
        );
        if (carId === latest.selectedCar) {
          const nextUp = data.garage.upgrades[carId] ?? DEFAULT_CAR_UPGRADES;
          getEngineRuntime()?.setCarUpgrades(nextUp);
          const { activeCustom } = computeDerivedGarageState(useGameStore.getState());
          syncLobbyCarState(carId, activeCustom, nextUp);
        }
        const audio = getAudioRuntime();
        audio?.unlock();
        audio?.playUiTick();
      } catch {
        useGameStore.getState().setUpgradeError('Network error while installing upgrade.');
      } finally {
        useGameStore.getState().setUpgradingKey(null);
      }
    } else {
      const currentUp = state.guestUpgrades[carId] ?? DEFAULT_CAR_UPGRADES;
      const cost = getNextUpgradeCost(currentUp[key]);
      if (cost === null) return;
      if (state.guestCareer.stats.credits < cost) {
        state.setUpgradeError(`Need ${cost} CR to install this stage.`);
        return;
      }
      const nextCarUp: CarUpgrades = { ...currentUp, [key]: currentUp[key] + 1 };
      state.setGuestCareer((prev) => ({
        ...prev,
        stats: { ...prev.stats, credits: prev.stats.credits - cost },
      }));
      state.setGuestUpgrades((prev) => ({ ...prev, [carId]: nextCarUp }));
      if (carId === state.selectedCar) {
        getEngineRuntime()?.setCarUpgrades(nextCarUp);
      }
      const audio = getAudioRuntime();
      audio?.unlock();
      audio?.playUiTick();
    }
  }, []);

  const handleToggleTilt = useCallback(async () => {
    const store = useGameStore.getState();
    if (store.tiltEnabled) {
      store.setTiltEnabled(false);
      return;
    }
    const devOrient = window.DeviceOrientationEvent as unknown as {
      requestPermission?: () => Promise<'granted' | 'denied'>;
    };
    if (devOrient && typeof devOrient.requestPermission === 'function') {
      try {
        const result = await devOrient.requestPermission();
        if (result === 'granted') {
          store.setTiltEnabled(true);
        }
      } catch {
        // permission denied or blocked
      }
    } else {
      store.setTiltEnabled(true);
    }
  }, []);

  const handleToggleMute = useCallback(() => {
    const audio = getAudioRuntime();
    if (!audio) return;
    audio.unlock();
    useGameStore.getState().setIsMuted(audio.toggleMute());
  }, []);

  const applySignedInUser = useCallback(
    (token: string, user: AuthUser) => {
      didManualAuthRef.current = true;
      const store = useGameStore.getState();
      store.setAuthChecked(true);
      clearLegacyStoredSessionId();
      store.setAuthToken(token);
      store.setAuthUser(user);
      store.setUpgradeError(null);
      store.setUnlockError(null);
      const engine = getEngineRuntime();
      engine?.setPersistLocalHighScore(false);
      if (typeof user.stats?.bestScore === 'number') {
        engine?.setHighScore(user.stats.bestScore);
      }
      applyAccountGarageAndSettings(user);
    },
    [applyAccountGarageAndSettings]
  );

  const signOutUser = useCallback(() => {
    didManualAuthRef.current = true;
    const store = useGameStore.getState();
    const currentToken = store.authToken;
    clearLegacyStoredSessionId();
    void apiFetch(`${API_URL}/api/auth/logout`, {
      method: 'POST',
      headers: currentToken ? { Authorization: `Bearer ${currentToken}` } : undefined,
    }).catch(() => {
      // Ignore network errors while clearing local session state
    });
    store.setAuthToken(null);
    store.setAuthUser(null);
    store.setUpgradeError(null);
    store.setUnlockError(null);
    skipNextCloudSyncRef.current = true;
    lastSyncedGarageJsonRef.current = '';
    skipNextSettingsSyncRef.current = true;
    lastSyncedSettingsJsonRef.current = '';

    const defaults = getDefaultSettings(detectMobileHardware());
    store.setSoloMode(defaults.soloMode);
    store.setIsMuted(defaults.isMuted);
    store.setAutoAccelerate(defaults.autoAccelerate);
    store.setTiltEnabled(defaults.tiltEnabled);
    store.setHapticsEnabled(defaults.hapticsEnabled);
    store.setGhostEnabled(defaults.ghostEnabled);
    store.setGhostReplay(null);

    const guestGarage = loadLocalGarageState();
    store.setSelectedCar(guestGarage.selectedCar);
    store.setCustomizations(guestGarage.customizations);
    store.setGuestUpgrades(guestGarage.upgrades);
    store.setGuestUnlockedCars(guestGarage.unlockedCars);
    const engine = getEngineRuntime();
    engine?.setPersistLocalHighScore(true);
    engine?.loadLocalHighScore();
  }, []);

  return {
    authToken,
    setAuthToken,
    authUser,
    setAuthUser,
    authChecked,
    selectedCar,
    customizations,
    activeCustom: derived.activeCustom,
    activeUnlockedCars: derived.activeUnlockedCars,
    activeUpgradesMap: derived.activeUpgradesMap,
    activeUpgrades: derived.activeUpgrades,
    activeCredits: derived.activeCredits,
    activeCareerXp: derived.activeCareerXp,
    activeStats: derived.activeStats,
    activeMissions: derived.activeMissions,
    activeModeBestScores: derived.activeModeBestScores,
    activeIsGrandmaster: derived.activeIsGrandmaster,
    rankInfo: derived.rankInfo,
    activeSpec: derived.activeSpec,
    effectiveSpec: derived.effectiveSpec,
    soloMode,
    setSoloMode,
    isMuted,
    setIsMuted,
    isMobileMode,
    autoAccelerate,
    setAutoAccelerate,
    tiltEnabled,
    hapticsEnabled,
    setHapticsEnabled,
    ghostEnabled,
    setGhostEnabled,
    upgradingKey,
    upgradeError,
    setUpgradeError,
    unlockingCarId,
    unlockError,
    setGuestCareer,
    handleSelectCar,
    handleUnlockCar,
    handleUpdateCustomization,
    handleResetCustomization,
    handlePurchaseUpgrade,
    handleToggleTilt,
    handleToggleMute,
    applySignedInUser,
    signOutUser,
  };
}
