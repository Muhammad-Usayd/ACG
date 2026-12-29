import { Suspense, lazy, useCallback, useEffect, useRef } from 'react';
import { WifiOff } from 'lucide-react';
import { ArcadeAudio } from './game/audio';
import { GameEngine } from './game/engine';
import {
  AuthUser,
  CAR_CLASSES,
  CAR_SPECS,
  InputState,
} from './game/types';
import {
  clearLegacyStoredSessionId,
  loadLocalGarageState,
  useAuthAndGarage,
} from './hooks/useAuthAndGarage';
import { useMultiplayerSocket } from './hooks/useMultiplayerSocket';
import { handleRunEndAction, useRunLifecycle } from './hooks/useRunLifecycle';
import { TitleOverlay } from './components/TitleOverlay';
import { GameHUD } from './components/GameHUD';
import {
  getEngineRuntime,
  sendRaceTelemetryMessage,
  setAudioRuntime,
  setEngineRuntime,
  useGameStore,
} from './store/useGameStore';

const GarageDrawer = lazy(() =>
  import('./components/GarageDrawer').then((m) => ({ default: m.GarageDrawer }))
);
const MissionsCareerModal = lazy(() =>
  import('./components/MissionsCareerModal').then((m) => ({ default: m.MissionsCareerModal }))
);
const AuthModal = lazy(() =>
  import('./components/AuthModal').then((m) => ({ default: m.AuthModal }))
);
const ProfileModal = lazy(() =>
  import('./components/ProfileModal').then((m) => ({ default: m.ProfileModal }))
);
const LeaderboardModal = lazy(() =>
  import('./components/LeaderboardModal').then((m) => ({ default: m.LeaderboardModal }))
);
const MultiplayerModal = lazy(() =>
  import('./components/MultiplayerModal').then((m) => ({ default: m.MultiplayerModal }))
);
const HowToPlayModal = lazy(() =>
  import('./components/HowToPlayModal').then((m) => ({ default: m.HowToPlayModal }))
);

export default function App() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const hud = useGameStore((s) => s.hud);
  const setHud = useGameStore((s) => s.setHud);
  const isOffline = useGameStore((s) => s.isOffline);
  const mpQuickMode = useGameStore((s) => s.mpQuickMode);
  const setMpQuickMode = useGameStore((s) => s.setMpQuickMode);

  const showGarage = useGameStore((s) => s.showGarage);
  const setShowGarage = useGameStore((s) => s.setShowGarage);
  const showMissions = useGameStore((s) => s.showMissions);
  const setShowMissions = useGameStore((s) => s.setShowMissions);
  const showAuthModal = useGameStore((s) => s.showAuthModal);
  const setShowAuthModal = useGameStore((s) => s.setShowAuthModal);
  const showProfileModal = useGameStore((s) => s.showProfileModal);
  const setShowProfileModal = useGameStore((s) => s.setShowProfileModal);
  const showHelpModal = useGameStore((s) => s.showHelpModal);
  const setShowHelpModal = useGameStore((s) => s.setShowHelpModal);
  const showLeaderboard = useGameStore((s) => s.showLeaderboard);
  const setShowLeaderboard = useGameStore((s) => s.setShowLeaderboard);
  const showMultiplayer = useGameStore((s) => s.showMultiplayer);
  const setShowMultiplayer = useGameStore((s) => s.setShowMultiplayer);
  const authContextMsg = useGameStore((s) => s.authContextMsg);
  const setAuthContextMsg = useGameStore((s) => s.setAuthContextMsg);
  const postAuthIntent = useGameStore((s) => s.postAuthIntent);
  const setPostAuthIntent = useGameStore((s) => s.setPostAuthIntent);

  const authGarage = useAuthAndGarage();
  const runLifecycle = useRunLifecycle();
  const multiplayer = useMultiplayerSocket();

  useEffect(() => {
    const syncNetworkStatus = () => {
      useGameStore.getState().setIsOffline(navigator.onLine === false);
    };
    syncNetworkStatus();
    window.addEventListener('online', syncNetworkStatus);
    window.addEventListener('offline', syncNetworkStatus);
    return () => {
      window.removeEventListener('online', syncNetworkStatus);
      window.removeEventListener('offline', syncNetworkStatus);
    };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const audio = new ArcadeAudio();
    const engine = new GameEngine(
      canvas,
      audio,
      (snapshot) => setHud(snapshot),
      {
        onRunEnd: (summary) => handleRunEndAction(summary),
        onTelemetry: (telemetry) => sendRaceTelemetryMessage(telemetry),
      }
    );

    const initial = useGameStore.getState();
    const initialCustom =
      initial.customizations[initial.selectedCar] ??
      CAR_SPECS.find((c) => c.id === initial.selectedCar)?.defaultCustomization ??
      CAR_SPECS[0].defaultCustomization;
    const initialUpgrades = (
      initial.authUser?.garage?.upgrades ?? initial.guestUpgrades
    )[initial.selectedCar];

    engine.setMobileMode(initial.isMobileMode);
    engine.setAutoAccelerate(initial.autoAccelerate);
    engine.setHapticsEnabled(initial.hapticsEnabled);
    engine.setCarSpec(initial.selectedCar, initialCustom, initialUpgrades);

    setAudioRuntime(audio);
    setEngineRuntime(engine);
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

      if (
        (status === 'PLAYING' || status === 'PAUSED') &&
        ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(code)
      ) {
        e.preventDefault();
      }

      if (!e.repeat) {
        if (code === 'KeyM') {
          audio.unlock();
          useGameStore.getState().setIsMuted(audio.toggleMute());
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

        if (code === 'Escape' && status !== 'PLAYING') {
          const st = useGameStore.getState();
          if (st.showProfileModal) {
            st.setShowProfileModal(false);
            return;
          }
          if (st.showAuthModal) {
            st.setShowAuthModal(false);
            st.setAuthContextMsg(null);
            st.setPostAuthIntent(null);
            return;
          }
          if (st.showHelpModal) {
            st.setShowHelpModal(false);
            return;
          }
          if (st.showGarage) {
            st.setShowGarage(false);
            return;
          }
          if (st.showMissions) {
            st.setShowMissions(false);
            return;
          }
          if (st.showLeaderboard) {
            st.setShowLeaderboard(false);
            return;
          }
          if (st.showMultiplayer && !st.room) {
            st.setShowMultiplayer(false);
            return;
          }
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
      setEngineRuntime(null);
      setAudioRuntime(null);
    };
  }, [setHud]);

  const handleOpenMultiplayer = useCallback(() => {
    if (!authGarage.authUser) {
      setAuthContextMsg('Sign in or create a free account to race friends or join Public Quick Match.');
      setPostAuthIntent('multiplayer');
      setShowAuthModal(true);
      return;
    }
    multiplayer.setWsError(null);
    setShowMultiplayer(true);
  }, [authGarage.authUser, multiplayer, setAuthContextMsg, setPostAuthIntent, setShowAuthModal, setShowMultiplayer]);

  const handleAuthenticated = useCallback(
    (token: string, user: AuthUser) => {
      runLifecycle.invalidateRunTokens();
      authGarage.applySignedInUser(token, user);
      setShowAuthModal(false);
      setAuthContextMsg(null);

      if (postAuthIntent === 'save_score' && runLifecycle.lastRunSummary) {
        runLifecycle.setScoreSaved(false);
        runLifecycle.setScoreError(
          'Signed in! Runs started as a guest cannot be posted retroactively — start a new run to rank on the leaderboard.',
          'RUN_TOKEN_MISSING'
        );
      } else if (postAuthIntent === 'multiplayer') {
        setShowMultiplayer(true);
      } else if (postAuthIntent === 'leaderboard') {
        setShowLeaderboard(true);
      }
      setPostAuthIntent(null);
    },
    [
      postAuthIntent,
      runLifecycle,
      authGarage,
      setShowAuthModal,
      setAuthContextMsg,
      setShowMultiplayer,
      setShowLeaderboard,
      setPostAuthIntent,
    ]
  );

  const handleSignOut = useCallback(() => {
    runLifecycle.resetRunLifecycle();
    multiplayer.clearMultiplayerState();
    setShowMultiplayer(false);
    authGarage.signOutUser();
  }, [runLifecycle, multiplayer, authGarage, setShowMultiplayer]);

  const handleMainMenu = useCallback(() => {
    if (hud.isMultiplayer) {
      multiplayer.handleLeaveRoom();
    } else {
      getEngineRuntime()?.returnToTitle();
    }
  }, [hud.isMultiplayer, multiplayer]);

  const handleTouchInput = useCallback((partial: Partial<InputState>) => {
    getEngineRuntime()?.setInput(partial);
  }, []);

  const activeClassLabel =
    CAR_CLASSES.find((c) => c.id === authGarage.activeSpec.carClass)?.label ?? '';
  const completedMissionCount = authGarage.activeMissions.filter((m) => m.completed).length;

  return (
    <main className="relative w-screen h-[100dvh] overflow-hidden bg-[#0c0e12]">
      <div className="absolute inset-0">
        <canvas ref={canvasRef} className="block w-full h-full" />
      </div>

      {isOffline && (
        <div
          role="status"
          aria-live="polite"
          className="fixed top-3 left-1/2 -translate-x-1/2 z-50 px-3.5 py-1.5 bg-[#12151d]/95 border border-[#f59e0b]/60 text-[#fde68a] text-xs font-medium flex items-center gap-2 pointer-events-none"
        >
          <WifiOff className="w-3.5 h-3.5 text-[#f59e0b] shrink-0" />
          <span>Offline — leaderboard &amp; cloud garage sync paused</span>
        </div>
      )}

      {hud.status === 'TITLE' && (
        <TitleOverlay
          highScore={hud.highScore}
          rankTitle={authGarage.rankInfo.current.title}
          rankColor={authGarage.rankInfo.current.color}
          completedMissionCount={completedMissionCount}
          totalMissionCount={authGarage.activeMissions.length}
          credits={authGarage.activeCredits}
          authUser={authGarage.authUser}
          isMuted={authGarage.isMuted}
          activeSpec={authGarage.activeSpec}
          activeClassLabel={activeClassLabel}
          activeCustom={authGarage.activeCustom}
          effectiveMaxSpeedKmh={authGarage.effectiveSpec.maxSpeedKmh}
          speedRating={authGarage.effectiveSpec.speedRating}
          handlingRating={authGarage.effectiveSpec.handlingRating}
          armorRating={authGarage.effectiveSpec.armorRating}
          maxArmor={authGarage.effectiveSpec.maxArmor}
          soloMode={authGarage.soloMode}
          ghostEnabled={authGarage.ghostEnabled}
          ghostLoading={runLifecycle.ghostLoading}
          ghostUsername={runLifecycle.ghostReplay?.username ?? null}
          onOpenMissions={() => setShowMissions(true)}
          onOpenLeaderboard={() => setShowLeaderboard(true)}
          onOpenProfile={() => setShowProfileModal(true)}
          onSignOut={handleSignOut}
          onOpenAuth={() => {
            setAuthContextMsg(null);
            setPostAuthIntent(null);
            setShowAuthModal(true);
          }}
          onToggleMute={authGarage.handleToggleMute}
          onOpenHelp={() => setShowHelpModal(true)}
          onOpenGarage={() => {
            authGarage.setUpgradeError(null);
            setShowGarage(true);
          }}
          onSelectSoloMode={authGarage.setSoloMode}
          onStartSolo={runLifecycle.handleStartSolo}
          onOpenMultiplayer={handleOpenMultiplayer}
          onToggleGhost={() => authGarage.setGhostEnabled((v) => !v)}
        />
      )}

      {runLifecycle.runTokenWarning &&
        !hud.isMultiplayer &&
        (hud.status === 'PLAYING' || hud.status === 'PAUSED') && (
          <div
            role="status"
            aria-live="polite"
            className="fixed bottom-4 left-1/2 -translate-x-1/2 z-30 max-w-md px-3.5 py-2 bg-[#12151d]/95 border border-[#f59e0b]/50 text-[#fde68a] text-xs font-medium text-center pointer-events-none"
          >
            {runLifecycle.runTokenWarning}
          </div>
        )}

      <GameHUD
        hud={hud}
        isMobileMode={authGarage.isMobileMode}
        autoAccelerate={authGarage.autoAccelerate}
        tiltEnabled={authGarage.tiltEnabled}
        hapticsEnabled={authGarage.hapticsEnabled}
        authUser={authGarage.authUser}
        scoreSaved={runLifecycle.scoreSaved}
        scoreError={runLifecycle.scoreError}
        scoreErrorCode={runLifecycle.scoreErrorCode}
        isOffline={isOffline}
        lastSettlement={runLifecycle.lastSettlement}
        raceFeed={multiplayer.raceFeed}
        isMuted={authGarage.isMuted}
        onToggleMute={authGarage.handleToggleMute}
        onToggleAutoAccelerate={() => authGarage.setAutoAccelerate((v) => !v)}
        onToggleTilt={authGarage.handleToggleTilt}
        onToggleHaptics={() => authGarage.setHapticsEnabled((v) => !v)}
        onPause={() => getEngineRuntime()?.pauseGame()}
        onResume={() => getEngineRuntime()?.resumeGame()}
        onRestart={runLifecycle.handleStartSolo}
        onMainMenu={handleMainMenu}
        onOpenLeaderboard={() => setShowLeaderboard(true)}
        onRetrySaveScore={runLifecycle.handleRetrySaveScore}
        onOpenAuthForScore={() => {
          setAuthContextMsg('Sign in or create an account to save future runs to the global leaderboard.');
          setPostAuthIntent('save_score');
          setShowAuthModal(true);
        }}
        onOpenHelp={() => {
          const engine = getEngineRuntime();
          if (engine?.getStatus() === 'PLAYING') {
            engine.pauseGame();
          }
          setShowHelpModal(true);
        }}
        onTouchInput={handleTouchInput}
      />

      <Suspense fallback={null}>
        {showGarage && (
          <GarageDrawer
            selectedCar={authGarage.selectedCar}
            unlockedCars={authGarage.activeUnlockedCars}
            customizations={authGarage.customizations}
            upgrades={authGarage.activeUpgradesMap}
            credits={authGarage.activeCredits}
            upgradingKey={authGarage.upgradingKey}
            upgradeError={authGarage.upgradeError}
            unlockingCarId={authGarage.unlockingCarId}
            unlockError={authGarage.unlockError}
            onSelectCar={authGarage.handleSelectCar}
            onUnlockCar={authGarage.handleUnlockCar}
            onUpdateCustomization={authGarage.handleUpdateCustomization}
            onResetCustomization={authGarage.handleResetCustomization}
            onPurchaseUpgrade={authGarage.handlePurchaseUpgrade}
            onClose={() => setShowGarage(false)}
          />
        )}

        {showMissions && (
          <MissionsCareerModal
            credits={authGarage.activeCredits}
            careerXp={authGarage.activeCareerXp}
            stats={authGarage.activeStats}
            missions={authGarage.activeMissions}
            isGrandmaster={authGarage.activeIsGrandmaster}
            unlockedCount={authGarage.activeUnlockedCars.length}
            totalCars={CAR_SPECS.length}
            modeBestScores={authGarage.activeModeBestScores}
            isGuest={!authGarage.authUser}
            onOpenAuth={() => {
              setShowMissions(false);
              setAuthContextMsg('Sign in or create an account to save credits & upgrades to the cloud.');
              setPostAuthIntent(null);
              setShowAuthModal(true);
            }}
            onClose={() => setShowMissions(false)}
          />
        )}

        {showAuthModal && (
          <AuthModal
            contextMessage={authContextMsg}
            guestGarage={authGarage.authUser ? undefined : loadLocalGarageState()}
            onClose={() => {
              setShowAuthModal(false);
              setAuthContextMsg(null);
              setPostAuthIntent(null);
              multiplayer.clearPendingInvite();
            }}
            onAuthenticated={handleAuthenticated}
          />
        )}

        {showProfileModal && authGarage.authUser && authGarage.authToken && (
          <ProfileModal
            authToken={authGarage.authToken}
            authUser={authGarage.authUser}
            onClose={() => setShowProfileModal(false)}
            onUpdated={(nextToken, nextUser) => {
              clearLegacyStoredSessionId();
              authGarage.setAuthToken(nextToken);
              authGarage.setAuthUser((prev) => (prev && prev.id === nextUser.id ? nextUser : prev));
              setShowProfileModal(false);
            }}
          />
        )}

        {showLeaderboard && (
          <LeaderboardModal
            authToken={authGarage.authToken}
            authUser={authGarage.authUser}
            initialModeFilter={hud.status === 'GAME_OVER' ? authGarage.soloMode : 'all'}
            refreshKey={runLifecycle.scoreSaveVersion}
            onClose={() => setShowLeaderboard(false)}
            onOpenAuth={() => {
              setShowLeaderboard(false);
              setAuthContextMsg('Sign in or create an account to post your scores.');
              setPostAuthIntent('leaderboard');
              setShowAuthModal(true);
            }}
          />
        )}

        {showMultiplayer && authGarage.authUser && (
          <MultiplayerModal
            authUser={authGarage.authUser}
            selectedCar={authGarage.selectedCar}
            activeCustomization={authGarage.activeCustom}
            activeUpgrades={authGarage.activeUpgrades}
            selectedQuickMode={mpQuickMode}
            room={multiplayer.room}
            standings={multiplayer.standings}
            lastSettlement={runLifecycle.lastSettlement}
            wsError={multiplayer.wsError}
            wsConnected={multiplayer.wsConnected}
            onSelectQuickMode={setMpQuickMode}
            onQuickMatch={multiplayer.handleQuickMatch}
            onCreateRoom={multiplayer.handleCreateRoom}
            onJoinRoom={multiplayer.handleJoinRoom}
            onChangeRoomMode={multiplayer.handleChangeRoomMode}
            onLeaveRoom={multiplayer.handleLeaveRoom}
            onOpenGarage={() => {
              authGarage.setUpgradeError(null);
              setShowGarage(true);
            }}
            onToggleReady={() => multiplayer.sendWs({ type: 'room:ready' })}
            onStartRace={() => multiplayer.sendWs({ type: 'room:start' })}
            onRematch={() => multiplayer.sendWs({ type: 'room:rematch' })}
            onClose={() => setShowMultiplayer(false)}
          />
        )}

        {showHelpModal && <HowToPlayModal onClose={() => setShowHelpModal(false)} />}
      </Suspense>
    </main>
  );
}
