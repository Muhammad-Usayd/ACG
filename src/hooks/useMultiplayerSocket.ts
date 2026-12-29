import { useCallback, useEffect } from 'react';
import { WS_URL } from '../api';
import {
  MultiplayerStanding,
  RaceFeedItem,
  RemoteRacer,
  RoomSnapshot,
  SoloGameMode,
} from '../game/types';
import {
  computeDerivedGarageState,
  getAudioRuntime,
  getEngineRuntime,
  sendWsMessage,
  setWsRuntime,
  useGameStore,
} from '../store/useGameStore';
import {
  adoptMultiplayerRunTokenAction,
  invalidateRunTokensAction,
} from './useRunLifecycle';

export function useMultiplayerSocket() {
  const authToken = useGameStore((s) => s.authToken);
  const authUser = useGameStore((s) => s.authUser);
  const authChecked = useGameStore((s) => s.authChecked);
  const pendingInviteCode = useGameStore((s) => s.pendingInviteCode);
  const wsConnected = useGameStore((s) => s.wsConnected);
  const wsError = useGameStore((s) => s.wsError);
  const room = useGameStore((s) => s.room);
  const standings = useGameStore((s) => s.standings);
  const raceFeed = useGameStore((s) => s.raceFeed);

  const setWsError = useGameStore((s) => s.setWsError);
  const authUserId = authUser?.id ?? null;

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

  useEffect(() => {
    if (authChecked && pendingInviteCode && !authUser) {
      const store = useGameStore.getState();
      store.setAuthContextMsg(
        `Sign in or create an account to join Room ${pendingInviteCode}.`
      );
      store.setPostAuthIntent('multiplayer');
      store.setShowAuthModal(true);
    }
  }, [authChecked, pendingInviteCode, authUser]);

  useEffect(() => {
    if (!authToken || !authUserId) {
      setWsRuntime(null);
      const store = useGameStore.getState();
      store.setWsConnected(false);
      store.setRoom(null);
      store.setStandings(null);
      store.setRaceFeed([]);
      return;
    }

    let closedByEffect = false;
    let retryAttempt = 0;
    let reconnectTimer: number | null = null;
    let activeSocket: WebSocket | null = null;
    const maxRetries = 5;

    const connect = () => {
      if (closedByEffect) return;

      const store = useGameStore.getState();
      if (!WS_URL) {
        store.setWsConnected(false);
        store.setWsError('Multiplayer requires a secure (HTTPS/WSS) connection.');
        return;
      }

      let ws: WebSocket;
      try {
        ws = new WebSocket(WS_URL);
      } catch {
        store.setWsConnected(false);
        store.setWsError('Unable to open multiplayer connection.');
        return;
      }

      activeSocket = ws;
      setWsRuntime(ws);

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

        const current = useGameStore.getState();
        const type = String(msg.type || '');

        if (type === 'auth:ok') {
          retryAttempt = 0;
          current.setWsConnected(true);
          current.setWsError(null);
          const inviteCode = current.pendingInviteCode;
          if (inviteCode) {
            const { activeCustom, activeUpgrades } = computeDerivedGarageState(current);
            ws.send(
              JSON.stringify({
                type: 'room:join',
                code: inviteCode,
                carSpec: current.selectedCar,
                customization: activeCustom,
                upgrades: activeUpgrades,
              })
            );
            current.setPendingInviteCode(null);
            window.history.replaceState({}, '', window.location.pathname);
            current.setShowMultiplayer(true);
          }
        } else if (type === 'auth:error') {
          current.setWsConnected(false);
          current.setWsError(String(msg.message || 'Multiplayer authentication failed.'));
        } else if (type === 'room:error' || type === 'error') {
          current.setWsError(String(msg.message || 'Multiplayer error.'));
        } else if (type === 'room:update') {
          const nextRoom = msg.room as RoomSnapshot;
          current.setRoom(nextRoom);
          current.setStandings(null);
          current.setWsError(null);
          if (nextRoom.feed) {
            current.setRaceFeed(nextRoom.feed);
          }
          const engine = getEngineRuntime();
          if (nextRoom.status === 'LOBBY') {
            if (engine && engine.getStatus() !== 'TITLE') {
              engine.returnToTitle();
            }
            current.setShowMultiplayer(true);
          } else if (nextRoom.status === 'RACING') {
            const currentStatus = engine?.getStatus();
            if (currentStatus === 'PLAYING' || currentStatus === 'MP_WAITING') {
              current.setShowMultiplayer(false);
            } else {
              current.setWsError(
                'Reconnected to an active race — live standings update until the finish.'
              );
              current.setShowMultiplayer(true);
            }
          }
        } else if (type === 'room:countdown') {
          current.setRoom(msg.room as RoomSnapshot);
          const audio = getAudioRuntime();
          audio?.unlock();
          audio?.playUiTick();
        } else if (type === 'room:race_start') {
          const activeRoom = msg.room as RoomSnapshot;
          current.setRoom(activeRoom);
          current.setStandings(null);
          current.setRaceFeed(activeRoom.feed ?? []);
          current.setShowMultiplayer(false);

          const { activeCustom, activeUpgrades } = computeDerivedGarageState(current);
          const myId = current.authUser?.id;
          const me = activeRoom.players.find((p) => p.userId === myId);
          const carToUse = me?.carSpec ?? current.selectedCar;
          const customToUse = me?.customization ?? activeCustom;
          const upgradesToUse = me?.upgrades ?? activeUpgrades;
          const startOffset = me?.xOffset ?? 0;
          const serverRunToken =
            typeof msg.runToken === 'string' && msg.runToken.length > 0 ? msg.runToken : null;
          adoptMultiplayerRunTokenAction(serverRunToken);

          getEngineRuntime()?.startMultiplayerRace(
            carToUse,
            activeRoom.trackSeed,
            myId ?? 0,
            startOffset,
            activeRoom.players,
            customToUse,
            upgradesToUse,
            activeRoom.gameMode
          );
        } else if (type === 'room:telemetry') {
          const players = msg.players as RemoteRacer[];
          getEngineRuntime()?.updateRemoteRacers(players);
        } else if (type === 'room:feed') {
          const item = msg.item as RaceFeedItem | undefined;
          if (item) {
            current.setRaceFeed((prev) => [item, ...prev].slice(0, 5));
          }
        } else if (type === 'room:finished') {
          const finishedRoom = msg.room as RoomSnapshot;
          const finalStandings = msg.standings as MultiplayerStanding[];
          current.setRoom(finishedRoom);
          current.setStandings(finalStandings);
          getEngineRuntime()?.concludeMultiplayerRace();
          current.setShowMultiplayer(true);
        } else if (type === 'room:left') {
          current.setRoom(null);
          current.setStandings(null);
          current.setRaceFeed([]);
        }
      };

      ws.onerror = () => {
        if (!closedByEffect) {
          useGameStore.getState().setWsConnected(false);
        }
      };

      ws.onclose = () => {
        if (closedByEffect) return;
        const current = useGameStore.getState();
        current.setWsConnected(false);
        setWsRuntime(null);
        if (retryAttempt < maxRetries) {
          const delayMs = Math.min(8000, 1000 * Math.pow(2, retryAttempt));
          retryAttempt += 1;
          reconnectTimer = window.setTimeout(connect, delayMs);
        } else {
          current.setWsError('Could not connect to multiplayer server. Please try again later.');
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
      setWsRuntime(null);
    };
  }, [authToken, authUserId]);

  const sendWs = useCallback((payload: unknown) => {
    sendWsMessage(payload);
  }, []);

  const handleQuickMatch = useCallback((mode: SoloGameMode) => {
    const state = useGameStore.getState();
    const { activeCustom, activeUpgrades } = computeDerivedGarageState(state);
    state.setWsError(null);
    sendWsMessage({
      type: 'room:quick_match',
      carSpec: state.selectedCar,
      customization: activeCustom,
      upgrades: activeUpgrades,
      gameMode: mode,
    });
  }, []);

  const handleCreateRoom = useCallback((mode: SoloGameMode) => {
    const state = useGameStore.getState();
    const { activeCustom, activeUpgrades } = computeDerivedGarageState(state);
    state.setWsError(null);
    sendWsMessage({
      type: 'room:create',
      carSpec: state.selectedCar,
      customization: activeCustom,
      upgrades: activeUpgrades,
      gameMode: mode,
    });
  }, []);

  const handleJoinRoom = useCallback((code: string) => {
    const state = useGameStore.getState();
    const { activeCustom, activeUpgrades } = computeDerivedGarageState(state);
    state.setWsError(null);
    sendWsMessage({
      type: 'room:join',
      code,
      carSpec: state.selectedCar,
      customization: activeCustom,
      upgrades: activeUpgrades,
    });
  }, []);

  const handleChangeRoomMode = useCallback((mode: SoloGameMode) => {
    sendWsMessage({ type: 'room:mode', gameMode: mode });
  }, []);

  const handleLeaveRoom = useCallback(() => {
    invalidateRunTokensAction();
    sendWsMessage({ type: 'room:leave' });
    const store = useGameStore.getState();
    store.setRoom(null);
    store.setStandings(null);
    store.setRaceFeed([]);
    store.setShowMultiplayer(false);
    const engine = getEngineRuntime();
    if (engine && engine.getStatus() !== 'TITLE') {
      engine.returnToTitle();
    }
  }, []);

  const clearMultiplayerState = useCallback(() => {
    const store = useGameStore.getState();
    store.setWsError(null);
    store.setRoom(null);
    store.setStandings(null);
    store.setRaceFeed([]);
  }, []);

  const clearPendingInvite = useCallback(() => {
    const store = useGameStore.getState();
    if (store.pendingInviteCode) {
      store.setPendingInviteCode(null);
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, []);

  return {
    wsConnected,
    wsError,
    setWsError,
    room,
    standings,
    raceFeed,
    sendWs,
    handleQuickMatch,
    handleCreateRoom,
    handleJoinRoom,
    handleChangeRoomMode,
    handleLeaveRoom,
    clearMultiplayerState,
    clearPendingInvite,
  };
}
