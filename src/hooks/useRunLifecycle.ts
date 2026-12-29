import { useCallback, useEffect } from 'react';
import { API_URL, apiFetch, readJsonResponse } from '../api';
import type { RunSummary } from '../game/engine';
import {
  ApiErrorCode,
  CarSpecId,
  CloudGarageState,
  GhostReplay,
  ModeBestScores,
  RunSettlementResult,
  SoloGameMode,
  formatRunErrorMessage,
  isRetryableRunError,
} from '../game/types';
import {
  computeDerivedGarageState,
  getEngineRuntime,
  useGameStore,
} from '../store/useGameStore';
import { settleGuestRunState } from './useAuthAndGarage';

// Module-level active run-token tracking shared across callbacks without React render lag
let activeRunTokenPromise: Promise<string | null> | null = null;
let lastRunToken: string | null = null;
let lastRunTokenFailureCode: ApiErrorCode | null = null;
let runTokenSeq = 0;

function isLikelyOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

export async function fetchGhostForCurrentSetupAction(
  mode: SoloGameMode,
  carId: CarSpecId
): Promise<void> {
  const store = useGameStore.getState();
  store.setGhostLoading(true);
  try {
    const res = await apiFetch(
      `${API_URL}/api/ghost?mode=${encodeURIComponent(mode)}&car=${encodeURIComponent(carId)}`
    );
    if (res.ok) {
      const data = (await res.json()) as { ghost: GhostReplay | null };
      useGameStore.getState().setGhostReplay(data.ghost ?? null);
    } else {
      useGameStore.getState().setGhostReplay(null);
    }
  } catch {
    useGameStore.getState().setGhostReplay(null);
  } finally {
    useGameStore.getState().setGhostLoading(false);
  }
}

export function invalidateRunTokensAction(): void {
  runTokenSeq += 1;
  activeRunTokenPromise = null;
  lastRunToken = null;
  lastRunTokenFailureCode = null;
}

export function adoptMultiplayerRunTokenAction(serverRunToken: string | null): void {
  runTokenSeq += 1;
  activeRunTokenPromise = serverRunToken ? Promise.resolve(serverRunToken) : null;
  lastRunToken = serverRunToken;
  lastRunTokenFailureCode = serverRunToken ? null : 'RUN_TOKEN_MISSING';
  useGameStore.getState().setLastSettlement(null);
}

export function resetRunLifecycleAction(): void {
  invalidateRunTokensAction();
  const store = useGameStore.getState();
  store.setLastRunSummary(null);
  store.setScoreSaved(false);
  store.setScoreError(null, null);
  store.setLastSettlement(null);
  store.setRunTokenWarning(null);
}

export function requestRunTokenAction(
  token: string,
  carSpec: CarSpecId,
  gameMode: SoloGameMode
): Promise<string | null> {
  const seq = runTokenSeq + 1;
  runTokenSeq = seq;
  lastRunToken = null;
  lastRunTokenFailureCode = null;
  useGameStore.getState().setRunTokenWarning(null);

  const attempt = async (): Promise<{
    token: string | null;
    retryable: boolean;
    code: ApiErrorCode | null;
  }> => {
    if (isLikelyOffline()) {
      useGameStore.getState().setIsOffline(true);
      return { token: null, retryable: false, code: 'NETWORK_OFFLINE' };
    }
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
        const body = await readJsonResponse<{ error?: string; code?: ApiErrorCode }>(res);
        const errCode: ApiErrorCode =
          body.code ?? (res.status === 429 ? 'RATE_LIMITED' : 'SERVER_ERROR');
        console.warn('Run start token request failed with status', res.status, errCode);
        return {
          token: null,
          retryable: res.status >= 500 || res.status === 429,
          code: errCode,
        };
      }
      const data = await readJsonResponse<{ runToken?: string }>(res);
      const issued =
        typeof data.runToken === 'string' && data.runToken.length > 0 ? data.runToken : null;
      return {
        token: issued,
        retryable: false,
        code: issued ? null : 'RUN_TOKEN_MISSING',
      };
    } catch (err) {
      console.warn('Run start token error:', err);
      if (isLikelyOffline()) {
        useGameStore.getState().setIsOffline(true);
        return { token: null, retryable: false, code: 'NETWORK_OFFLINE' };
      }
      return { token: null, retryable: true, code: 'SERVER_ERROR' };
    }
  };

  const promise = (async (): Promise<string | null> => {
    let result = await attempt();
    if (!result.token && result.retryable && runTokenSeq === seq) {
      await new Promise((resolve) => window.setTimeout(resolve, 400));
      if (runTokenSeq === seq) {
        result = await attempt();
      }
    }
    if (runTokenSeq === seq) {
      if (result.token) {
        lastRunToken = result.token;
        lastRunTokenFailureCode = null;
        useGameStore.getState().setRunTokenWarning(null);
      } else {
        lastRunTokenFailureCode = result.code ?? 'RUN_TOKEN_MISSING';
        const warning =
          result.code === 'NETWORK_OFFLINE'
            ? 'Offline mode — run will not sync to leaderboard.'
            : result.code === 'RATE_LIMITED'
              ? 'Too many runs started quickly — playing unranked.'
              : 'Could not connect to record this run — playing unranked.';
        useGameStore.getState().setRunTokenWarning(warning);
      }
    }
    return result.token;
  })();

  activeRunTokenPromise = promise;
  return promise;
}

async function settleRunOnServerAction(
  token: string,
  summary: RunSummary,
  runToken: string,
  targetUserId?: number
): Promise<{ ok: boolean; code: ApiErrorCode | null; error: string | null }> {
  const requestUserId = targetUserId ?? useGameStore.getState().authUser?.id ?? null;
  if (isLikelyOffline()) {
    useGameStore.getState().setIsOffline(true);
    return {
      ok: false,
      code: 'NETWORK_OFFLINE',
      error: formatRunErrorMessage('NETWORK_OFFLINE'),
    };
  }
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
      const errBody = await readJsonResponse<{ error?: string; code?: ApiErrorCode }>(res);
      const errCode = errBody.code ?? (res.status === 429 ? 'RATE_LIMITED' : 'SERVER_ERROR');
      console.warn('Run settlement failed with status', res.status, errCode);
      return {
        ok: false,
        code: errCode,
        error: errBody.error ?? null,
      };
    }
    const data = await readJsonResponse<RunSettlementResult>(res);
    if (!data.stats || !data.missions) {
      return { ok: false, code: 'SERVER_ERROR', error: null };
    }
    const settled = data as RunSettlementResult;
    const store = useGameStore.getState();
    if (requestUserId !== null && store.authUser?.id !== requestUserId) {
      return { ok: true, code: null, error: null };
    }
    store.setLastSettlement(settled);
    store.setAuthUser((prev) =>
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
    return { ok: true, code: null, error: null };
  } catch (err) {
    console.warn('Run settlement error:', err);
    if (isLikelyOffline()) {
      useGameStore.getState().setIsOffline(true);
      return {
        ok: false,
        code: 'NETWORK_OFFLINE',
        error: formatRunErrorMessage('NETWORK_OFFLINE'),
      };
    }
    return { ok: false, code: 'SERVER_ERROR', error: null };
  }
}

async function submitScoreToServerAction(
  token: string,
  summary: RunSummary,
  runToken: string,
  targetUserId?: number
): Promise<void> {
  const store = useGameStore.getState();
  const requestUserId = targetUserId ?? store.authUser?.id ?? null;
  store.setScoreError(null, null);

  if (isLikelyOffline()) {
    store.setIsOffline(true);
    if (requestUserId === null || store.authUser?.id === requestUserId) {
      store.setScoreError(formatRunErrorMessage('NETWORK_OFFLINE'), 'NETWORK_OFFLINE');
    }
    return;
  }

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
      const errBody = await readJsonResponse<{ error?: string; code?: ApiErrorCode }>(res);
      const errCode: ApiErrorCode =
        errBody.code ?? (res.status === 429 ? 'RATE_LIMITED' : 'SERVER_ERROR');
      const message = formatRunErrorMessage(
        errCode,
        errBody.error ?? `Could not save score (HTTP ${res.status}).`
      );
      const latest = useGameStore.getState();
      if (requestUserId === null || latest.authUser?.id === requestUserId) {
        latest.setScoreError(message, errCode);
      }
      return;
    }

    const data = await readJsonResponse<{
      modeBestScores?: ModeBestScores;
      isGrandmaster?: boolean;
      garage?: CloudGarageState;
    }>(res);

    const latest = useGameStore.getState();
    latest.setAuthUser((prev) =>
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

    if (requestUserId === null || useGameStore.getState().authUser?.id === requestUserId) {
      useGameStore.getState().setScoreSaved(true);
      useGameStore.getState().setScoreError(null, null);
      useGameStore.getState().bumpScoreSaveVersion();
    }
    if (useGameStore.getState().ghostEnabled && !summary.isMultiplayer) {
      void fetchGhostForCurrentSetupAction(summary.gameMode, summary.carSpec);
    }
  } catch {
    const offline = isLikelyOffline();
    if (offline) {
      useGameStore.getState().setIsOffline(true);
    }
    const latest = useGameStore.getState();
    if (requestUserId === null || latest.authUser?.id === requestUserId) {
      const errCode: ApiErrorCode = offline ? 'NETWORK_OFFLINE' : 'SERVER_ERROR';
      latest.setScoreError(formatRunErrorMessage(errCode), errCode);
    }
  }
}

export function handleRunEndAction(summary: RunSummary): void {
  const store = useGameStore.getState();
  store.setLastRunSummary(summary);
  store.setScoreSaved(false);
  store.setScoreError(null, null);
  const token = store.authToken;
  const uid = store.authUser?.id;

  const runTokenPromise = activeRunTokenPromise;
  const runSeq = runTokenSeq;
  activeRunTokenPromise = null;

  if (token && uid) {
    void (async () => {
      const issuedRunToken = runTokenPromise ? await runTokenPromise : null;
      if (!issuedRunToken) {
        if (runTokenSeq === runSeq && useGameStore.getState().authUser?.id === uid) {
          const failureCode = lastRunTokenFailureCode ?? 'RUN_TOKEN_MISSING';
          const msg =
            failureCode === 'NETWORK_OFFLINE'
              ? formatRunErrorMessage('NETWORK_OFFLINE')
              : 'Unranked run: server verification token was unavailable when starting. Start a new run to save your score.';
          useGameStore.getState().setScoreError(msg, failureCode);
        }
        return;
      }
      if (runTokenSeq === runSeq) {
        lastRunToken = issuedRunToken;
      }
      const settleRes = await settleRunOnServerAction(token, summary, issuedRunToken, uid);
      if (!settleRes.ok && !isRetryableRunError(settleRes.code)) {
        if (useGameStore.getState().authUser?.id === uid) {
          useGameStore
            .getState()
            .setScoreError(
              formatRunErrorMessage(settleRes.code, settleRes.error),
              settleRes.code
            );
        }
        return;
      }
      await submitScoreToServerAction(token, summary, issuedRunToken, uid);
    })();
  } else {
    lastRunToken = null;
    store.setGuestCareer((prev) => {
      const { next, settlement } = settleGuestRunState(prev, summary);
      useGameStore.getState().setLastSettlement(settlement);
      return next;
    });
  }
}

export function handleStartSoloAction(): void {
  const engine = getEngineRuntime();
  if (engine?.getStatus() === 'PLAYING') return;
  const state = useGameStore.getState();
  const { activeCustom, activeUpgrades } = computeDerivedGarageState(state);

  state.setLastRunSummary(null);
  state.setLastSettlement(null);
  state.setScoreSaved(false);
  state.setScoreError(null, null);
  state.setRunTokenWarning(null);

  if (state.authToken) {
    void requestRunTokenAction(state.authToken, state.selectedCar, state.soloMode);
  } else {
    runTokenSeq += 1;
    activeRunTokenPromise = null;
    lastRunToken = null;
    lastRunTokenFailureCode = null;
  }

  engine?.setGhostState(state.ghostEnabled, state.ghostReplay);
  engine?.startNewGame(state.selectedCar, activeCustom, state.soloMode, activeUpgrades);
}

export function handleRetrySaveScoreAction(): void {
  const state = useGameStore.getState();
  if (!state.authToken || !state.lastRunSummary || state.scoreSaved) return;
  if (!isRetryableRunError(state.scoreErrorCode)) return;
  const runToken = lastRunToken;
  if (!runToken) {
    state.setScoreError(
      'Could not verify this run with the server. Start a new run to save your score.',
      'RUN_TOKEN_MISSING'
    );
    return;
  }
  const uid = state.authUser?.id;
  const summary = state.lastRunSummary;
  const token = state.authToken;
  const hadSettlement = Boolean(state.lastSettlement);
  void (async () => {
    if (!hadSettlement) {
      const settleRes = await settleRunOnServerAction(token, summary, runToken, uid);
      if (!settleRes.ok && !isRetryableRunError(settleRes.code)) {
        if (useGameStore.getState().authUser?.id === uid) {
          useGameStore
            .getState()
            .setScoreError(
              formatRunErrorMessage(settleRes.code, settleRes.error),
              settleRes.code
            );
        }
        return;
      }
    }
    await submitScoreToServerAction(token, summary, runToken, uid);
  })();
}

export function useRunLifecycle() {
  const ghostEnabled = useGameStore((s) => s.ghostEnabled);
  const soloMode = useGameStore((s) => s.soloMode);
  const selectedCar = useGameStore((s) => s.selectedCar);
  const ghostReplay = useGameStore((s) => s.ghostReplay);
  const ghostLoading = useGameStore((s) => s.ghostLoading);
  const lastRunSummary = useGameStore((s) => s.lastRunSummary);
  const lastSettlement = useGameStore((s) => s.lastSettlement);
  const scoreSaved = useGameStore((s) => s.scoreSaved);
  const scoreError = useGameStore((s) => s.scoreError);
  const scoreErrorCode = useGameStore((s) => s.scoreErrorCode);
  const runTokenWarning = useGameStore((s) => s.runTokenWarning);
  const scoreSaveVersion = useGameStore((s) => s.scoreSaveVersion);

  const setGhostReplay = useGameStore((s) => s.setGhostReplay);
  const setScoreSaved = useGameStore((s) => s.setScoreSaved);
  const setScoreError = useGameStore((s) => s.setScoreError);

  useEffect(() => {
    if (!ghostEnabled) {
      getEngineRuntime()?.setGhostState(false, null);
      return;
    }
    void fetchGhostForCurrentSetupAction(soloMode, selectedCar);
  }, [ghostEnabled, soloMode, selectedCar]);

  useEffect(() => {
    getEngineRuntime()?.setGhostState(ghostEnabled, ghostReplay);
  }, [ghostEnabled, ghostReplay]);

  const handleRunEnd = useCallback((summary: RunSummary) => handleRunEndAction(summary), []);
  const handleStartSolo = useCallback(() => handleStartSoloAction(), []);
  const handleRetrySaveScore = useCallback(() => handleRetrySaveScoreAction(), []);
  const invalidateRunTokens = useCallback(() => invalidateRunTokensAction(), []);
  const adoptMultiplayerRunToken = useCallback(
    (serverRunToken: string | null) => adoptMultiplayerRunTokenAction(serverRunToken),
    []
  );
  const resetRunLifecycle = useCallback(() => resetRunLifecycleAction(), []);

  return {
    ghostReplay,
    setGhostReplay,
    ghostLoading,
    lastRunSummary,
    lastSettlement,
    scoreSaved,
    setScoreSaved,
    scoreError,
    scoreErrorCode,
    setScoreError,
    runTokenWarning,
    scoreSaveVersion,
    handleRunEnd,
    handleStartSolo,
    handleRetrySaveScore,
    invalidateRunTokens,
    adoptMultiplayerRunToken,
    resetRunLifecycle,
  };
}
