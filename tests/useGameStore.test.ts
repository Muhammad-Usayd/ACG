// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GARAGE_STORAGE_KEY,
  GUEST_CAREER_KEY,
  buildGuestMissionsView,
  computeDerivedGarageState,
  loadGuestCareerState,
  loadLocalGarageState,
  setWsRuntime,
  syncLobbyCarState,
  useGameStore,
} from '../src/store/useGameStore.ts';
import { CAR_SPECS } from '../src/game/vehicles.ts';
import { DEFAULT_CAR_UPGRADES } from '../src/game/progression.ts';

describe('useGameStore and persistence helpers', () => {
  beforeEach(() => {
    localStorage.clear();
    setWsRuntime(null);
    useGameStore.setState({
      authToken: null,
      authUser: null,
      selectedCar: 'apex',
      customizations: {},
      guestUpgrades: {},
      guestUnlockedCars: ['apex'],
      scoreSaved: false,
      scoreError: null,
      scoreErrorCode: null,
      scoreSaveVersion: 0,
      room: null,
    });
  });

  it('sanitizes corrupt or partial local garage state cleanly', () => {
    localStorage.setItem(GARAGE_STORAGE_KEY, '{bad json');
    expect(loadLocalGarageState()).toEqual({
      selectedCar: 'apex',
      customizations: {},
      upgrades: {},
      unlockedCars: ['apex', 'drift', 'cobra_gt', 'hyper_f40', 'interceptor'],
    });

    localStorage.setItem(
      GARAGE_STORAGE_KEY,
      JSON.stringify({
        selectedCar: 'invalid_car',
        unlockedCars: ['apex', 'supra_mk4', 'fake_car'],
        upgrades: {
          supra_mk4: { engine: 99, nitro: -2, tires: 2, armor: 1 },
        },
      })
    );
    const loaded = loadLocalGarageState();
    expect(loaded.selectedCar).toBe('apex');
    expect(loaded.unlockedCars).toEqual(expect.arrayContaining(['apex', 'supra_mk4']));
    expect(loaded.unlockedCars).not.toContain('fake_car');
    expect(loaded.upgrades.supra_mk4).toEqual({
      engine: 3,
      nitro: 0,
      tires: 2,
      armor: 1,
    });
  });

  it('loads guest career stats and resolves active daily/weekly missions', () => {
    localStorage.setItem(
      GUEST_CAREER_KEY,
      JSON.stringify({
        stats: { credits: 1450, careerXp: 320, totalRuns: 4, bestScore: 18500 },
        modeBestScores: { classic: 18500, blitz: 9000 },
      })
    );
    const career = loadGuestCareerState();
    expect(career.stats.credits).toBe(1450);
    expect(career.stats.totalRuns).toBe(4);
    expect(career.modeBestScores?.blitz).toBe(9000);

    const freshMissions = buildGuestMissionsView({});
    expect(freshMissions.length).toBeGreaterThanOrEqual(4);
    expect(freshMissions.every((m) => m.progress === 0 && !m.completed)).toBe(true);

    const seeded = buildGuestMissionsView({
      [freshMissions[0].id]: {
        periodKey: freshMissions[0].periodKey,
        progress: freshMissions[0].target + 10,
        completed: true,
      },
      [freshMissions[1].id]: {
        periodKey: 'stale-period',
        progress: 999,
        completed: true,
      },
    });
    expect(seeded[0].progress).toBe(freshMissions[0].target);
    expect(seeded[0].completed).toBe(true);
    expect(seeded[1].progress).toBe(0);
    expect(seeded[1].completed).toBe(false);
  });

  it('clears scoreErrorCode automatically when scoreError is reset to null', () => {
    const store = useGameStore.getState();
    store.setScoreError('Session replaced', 'RUN_TOKEN_REPLACED');
    expect(useGameStore.getState().scoreError).toBe('Session replaced');
    expect(useGameStore.getState().scoreErrorCode).toBe('RUN_TOKEN_REPLACED');

    store.setScoreError(null, 'RUN_TOKEN_REPLACED');
    expect(useGameStore.getState().scoreError).toBeNull();
    expect(useGameStore.getState().scoreErrorCode).toBeNull();

    store.bumpScoreSaveVersion();
    expect(useGameStore.getState().scoreSaveVersion).toBe(1);
  });

  it('derives garage state from authUser over guest fallback and computes Grandmaster rank', () => {
    useGameStore.setState({
      selectedCar: 'spectre',
      guestUnlockedCars: ['apex'],
      guestCareer: {
        stats: {
          credits: 500,
          careerXp: 100,
          totalDistanceKm: 10,
          totalTakedowns: 1,
          totalNearMisses: 2,
          totalBosses: 0,
          totalRuns: 2,
          bestScore: 5000,
        },
        missions: {},
        modeBestScores: { classic: 5000, blitz: 0, endless: 0, hardcore: 0 },
      },
    });

    const guestDerived = computeDerivedGarageState(useGameStore.getState());
    expect(guestDerived.activeCredits).toBe(500);
    expect(guestDerived.activeIsGrandmaster).toBe(false);

    useGameStore.setState({
      authUser: {
        id: 7,
        username: 'ApexAce',
        avatar: null,
        isFounder: false,
        credits: 9999,
        careerXp: 50000,
        isGrandmaster: true,
        garage: {
          selectedCar: 'spectre',
          customizations: {},
          upgrades: {
            spectre: { ...DEFAULT_CAR_UPGRADES, engine: 3 },
          },
          unlockedCars: CAR_SPECS.map((c) => c.id),
        },
      },
    });

    const authDerived = computeDerivedGarageState(useGameStore.getState());
    expect(authDerived.activeCredits).toBe(9999);
    expect(authDerived.activeUpgrades.engine).toBe(3);
    expect(authDerived.activeIsGrandmaster).toBe(true);
    expect(authDerived.effectiveSpec.maxSpeedKmh).toBeGreaterThan(authDerived.activeSpec.maxSpeedKmh);
  });

  it('sends room:car websocket sync only while in LOBBY state', () => {
    const send = vi.fn();
    setWsRuntime({ readyState: WebSocket.OPEN, send } as unknown as WebSocket);

    // No room -> should not send
    syncLobbyCarState('apex', CAR_SPECS[0].defaultCustomization, DEFAULT_CAR_UPGRADES);
    expect(send).not.toHaveBeenCalled();

    // RACING room -> should not send
    useGameStore.setState({
      room: {
        code: 'ABCD',
        hostUserId: 1,
        status: 'RACING',
        gameMode: 'classic',
        isPublic: true,
        trackSeed: 123,
        countdownValue: 0,
        players: [],
      },
    });
    syncLobbyCarState('apex', CAR_SPECS[0].defaultCustomization, DEFAULT_CAR_UPGRADES);
    expect(send).not.toHaveBeenCalled();

    // LOBBY room -> sends room:car
    useGameStore.setState({
      room: {
        code: 'ABCD',
        hostUserId: 1,
        status: 'LOBBY',
        gameMode: 'classic',
        isPublic: true,
        trackSeed: 123,
        countdownValue: 0,
        players: [],
      },
    });
    syncLobbyCarState('apex', CAR_SPECS[0].defaultCustomization, DEFAULT_CAR_UPGRADES);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0][0] as string)).toMatchObject({
      type: 'room:car',
      carSpec: 'apex',
    });
  });
});
