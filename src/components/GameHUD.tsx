import React from 'react';
import {
  Volume2,
  VolumeX,
  Pause,
  Play,
  RotateCcw,
  ChevronLeft,
  ChevronRight,
  Flame,
  Trophy,
  UserCheck,
  Gauge,
  HelpCircle,
  Smartphone,
  Vibrate,
  Coins,
} from 'lucide-react';
import {
  ApiErrorCode,
  AuthUser,
  HudSnapshot,
  InputState,
  RaceFeedItem,
  RunSettlementResult,
  isRetryableRunError,
} from '../game/types';
import { DriverIdentity } from './DriverIdentity';

interface GameHUDProps {
  hud: HudSnapshot;
  isMobileMode: boolean;
  autoAccelerate: boolean;
  tiltEnabled: boolean;
  hapticsEnabled: boolean;
  authUser: AuthUser | null;
  scoreSaved: boolean;
  scoreError?: string | null;
  scoreErrorCode?: ApiErrorCode | null;
  isOffline?: boolean;
  lastSettlement: RunSettlementResult | null;
  raceFeed: RaceFeedItem[];
  isMuted: boolean;
  onToggleMute: () => void;
  onToggleAutoAccelerate: () => void;
  onToggleTilt: () => void;
  onToggleHaptics: () => void;
  onPause: () => void;
  onResume: () => void;
  onRestart: () => void;
  onMainMenu: () => void;
  onOpenLeaderboard: () => void;
  onRetrySaveScore?: () => void;
  onOpenAuthForScore: () => void;
  onOpenHelp: () => void;
  onTouchInput: (partial: Partial<InputState>) => void;
}

export const GameHUD: React.FC<GameHUDProps> = ({
  hud,
  isMobileMode,
  autoAccelerate,
  tiltEnabled,
  hapticsEnabled,
  authUser,
  scoreSaved,
  scoreError = null,
  scoreErrorCode = null,
  isOffline = false,
  lastSettlement,
  raceFeed,
  isMuted,
  onToggleMute,
  onToggleAutoAccelerate,
  onToggleTilt,
  onToggleHaptics,
  onPause,
  onResume,
  onRestart,
  onMainMenu,
  onOpenLeaderboard,
  onRetrySaveScore,
  onOpenAuthForScore,
  onOpenHelp,
  onTouchInput,
}) => {
  const timeLow = hud.timeLeft <= 10;
  const armorStatus =
    hud.armor <= 1 ? 'CRITICAL' : hud.armor === 2 && hud.maxArmor >= 3 ? 'CAUTION' : 'INTACT';
  const showActiveHud =
    hud.status === 'PLAYING' || hud.status === 'PAUSED' || hud.status === 'MP_WAITING';

  const envTags: string[] = [];
  if (hud.timeOfDay !== 'day') {
    envTags.push(hud.timeOfDay === 'night' ? 'NIGHT' : 'DUSK');
  }
  if (hud.weather !== 'clear') {
    envTags.push(hud.weather === 'rain' ? 'RAIN' : 'DUST');
  }

  return (
    <>
      {/* Active Gameplay Perimeter HUD */}
      {showActiveHud && (
        <div className="fixed inset-0 z-10 pointer-events-none flex flex-col justify-between p-3 sm:p-6 pt-safe pb-safe">
          {/* TOP PERIMETER BAR */}
          <div className="flex flex-col gap-2">
            <div className="flex items-start justify-between gap-2 sm:gap-4">
              {/* Top-Left: Score, Combo & Ghost Gap */}
              <div className="flex flex-col min-w-0">
                <span className="text-[10px] sm:text-[11px] font-medium tracking-[0.14em] text-[#94a3b8] uppercase truncate">
                  Score {hud.highScore > 0 && !hud.isMultiplayer ? `· Best ${hud.highScore.toLocaleString()}` : ''}
                </span>
                <div className="flex items-baseline gap-2 sm:gap-3">
                  <span className="font-mono-num text-xl sm:text-3xl font-bold text-[#f5f2eb] tracking-tight">
                    {hud.score.toLocaleString()}
                  </span>
                  {hud.combo > 1 && (
                    <span className="font-mono-num text-xs sm:text-base font-bold text-[#f59e0b]">
                      x{hud.combo}
                    </span>
                  )}
                </div>
                {hud.combo > 1 && (
                  <div className="w-24 sm:w-28 h-1 bg-white/10 mt-1 overflow-hidden">
                    <div
                      className="h-full bg-[#f59e0b]"
                      style={{ width: `${Math.round(hud.comboTimer * 100)}%` }}
                    />
                  </div>
                )}
                {hud.ghostEnabled && !hud.isMultiplayer && hud.ghostGapKm !== null && (
                  <div className="text-[10px] sm:text-[11px] font-mono-num font-semibold mt-1">
                    <span className="text-[#94a3b8]">GHOST </span>
                    <span className={hud.ghostGapKm >= 0 ? 'text-[#10b981]' : 'text-[#38bdf8]'}>
                      {hud.ghostGapKm >= 0 ? '+' : ''}
                      {hud.ghostGapKm.toFixed(2)} km
                    </span>
                  </div>
                )}
              </div>

              {/* Top-Center: Sector, Position (MP), Environment & Countdown Timer */}
              <div className="flex flex-col items-center text-center shrink-0">
                <span className="text-[10px] sm:text-[11px] font-medium tracking-[0.14em] text-[#94a3b8] uppercase">
                  {hud.isMultiplayer
                    ? `Pos ${hud.multiplayerRank}/${hud.multiplayerTotal} · S${hud.sector}`
                    : `${hud.gameMode === 'blitz' ? 'Blitz · ' : hud.gameMode === 'hardcore' ? 'Hardcore · ' : ''}Sector ${hud.sector} · ${hud.distanceKm.toFixed(2)} km`}
                  {envTags.length > 0 ? ` · ${envTags.join(' / ')}` : ''}
                </span>
                {hud.gameMode === 'endless' ? (
                  <div className="flex items-baseline gap-1">
                    <span className="font-display text-xl sm:text-3xl font-extrabold italic tracking-wider text-[#f59e0b]">
                      ENDLESS
                    </span>
                  </div>
                ) : (
                  <div className="flex items-baseline gap-1">
                    <span
                      className={`font-mono-num text-2xl sm:text-4xl font-bold tracking-tight ${
                        timeLow ? 'text-[#ef4444]' : 'text-[#f5f2eb]'
                      }`}
                    >
                      {hud.timeLeft.toFixed(1)}
                    </span>
                    <span className="text-[10px] sm:text-xs font-semibold text-[#94a3b8]">SEC</span>
                  </div>
                )}
              </div>

              {/* Top-Right: Armor + Mute + Pause + Help */}
              <div className="flex items-start gap-2 sm:gap-4 shrink-0">
                <div className="hidden sm:flex flex-col items-end">
                  <span className="text-[11px] font-medium tracking-[0.16em] text-[#94a3b8] uppercase">
                    Armor {hud.armor}/{hud.maxArmor} · {armorStatus}
                  </span>
                  <div className="flex items-center gap-1.5 mt-1.5" aria-label={`Armor ${hud.armor} of ${hud.maxArmor}`}>
                    {Array.from({ length: hud.maxArmor }).map((_, idx) => {
                      const active = idx < hud.armor;
                      return (
                        <div
                          key={idx}
                          className={`h-2.5 w-6 transition-colors duration-150 ${
                            active
                              ? hud.armor <= 1
                                ? 'bg-[#ef4444]'
                                : 'bg-[#e63946]'
                              : 'bg-white/15'
                          }`}
                        />
                      );
                    })}
                  </div>
                </div>

                {/* Compact armor bars on narrow phones */}
                <div className="flex sm:hidden flex-col items-end justify-center pt-1">
                  <span className="text-[10px] font-medium text-[#94a3b8] uppercase">
                    ARM {hud.armor}/{hud.maxArmor}
                  </span>
                  <div className="flex items-center gap-1 mt-1">
                    {Array.from({ length: hud.maxArmor }).map((_, idx) => (
                      <div
                        key={idx}
                        className={`h-2 w-3.5 ${
                          idx < hud.armor ? 'bg-[#e63946]' : 'bg-white/15'
                        }`}
                      />
                    ))}
                  </div>
                </div>

                <div className="flex items-center gap-1.5 sm:gap-2 pointer-events-auto">
                  <button
                    type="button"
                    onClick={onToggleMute}
                    aria-label={isMuted ? 'Unmute audio' : 'Mute audio'}
                    className="min-h-[44px] min-w-[44px] flex items-center justify-center border border-white/15 bg-[#101319]/90 text-[#f5f2eb] hover:border-white/35 transition-colors cursor-pointer"
                  >
                    {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
                  </button>
                  {!hud.isMultiplayer ? (
                    <button
                      type="button"
                      onClick={hud.status === 'PAUSED' ? onResume : onPause}
                      aria-label={hud.status === 'PAUSED' ? 'Resume race' : 'Pause race'}
                      className="min-h-[44px] min-w-[44px] flex items-center justify-center border border-white/15 bg-[#101319]/90 text-[#f5f2eb] hover:border-white/35 transition-colors cursor-pointer"
                    >
                      {hud.status === 'PAUSED' ? <Play className="w-4 h-4" /> : <Pause className="w-4 h-4" />}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={onMainMenu}
                      aria-label="Leave multiplayer race"
                      className="min-h-[44px] px-3 flex items-center justify-center border border-white/15 bg-[#101319]/90 text-xs font-semibold text-[#cbd5e1] hover:text-white cursor-pointer"
                    >
                      Leave
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={onOpenHelp}
                    aria-label="How to play"
                    title="How to play"
                    className="min-h-[44px] min-w-[44px] flex items-center justify-center border border-white/15 bg-[#101319]/90 text-[#f59e0b] hover:border-white/35 transition-colors cursor-pointer"
                  >
                    <HelpCircle className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </div>

            {/* Boss Pursuit HP Bar */}
            {hud.bossActive && hud.bossMaxHp > 0 && (
              <div className="mx-auto w-full max-w-xs px-3 py-1.5 bg-[#0d1016]/90 border border-[#e63946]/60">
                <div className="flex items-center justify-between text-[10px] font-bold tracking-[0.14em] uppercase">
                  <span className="text-[#ef4444]">Chief Interceptor</span>
                  <span className="font-mono-num text-[#f5f2eb]">
                    {hud.bossHp}/{hud.bossMaxHp} HP
                  </span>
                </div>
                <div className="w-full h-1.5 bg-white/15 mt-1 overflow-hidden">
                  <div
                    className="h-full bg-[#e63946] transition-[width] duration-150"
                    style={{ width: `${Math.round((hud.bossHp / hud.bossMaxHp) * 100)}%` }}
                  />
                </div>
              </div>
            )}

            {/* Live Multiplayer Race Feed */}
            {hud.isMultiplayer && raceFeed.length > 0 && (
              <div className="flex flex-col items-start gap-1 max-w-xs">
                {raceFeed.slice(0, 3).map((item) => (
                  <div
                    key={item.id}
                    className="px-2.5 py-1 bg-[#0d1016]/85 border border-white/10 text-[11px] font-medium tracking-wide"
                  >
                    <span
                      className={
                        item.tone === 'crimson'
                          ? 'text-[#fca5a5]'
                          : item.tone === 'emerald'
                            ? 'text-[#6ee7b7]'
                            : item.tone === 'amber'
                              ? 'text-[#fcd34d]'
                              : 'text-[#cbd5e1]'
                      }
                    >
                      {item.text}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* TRANSIENT SECTOR BANNER / CALLOUT */}
          <div className="flex flex-col items-center gap-2 my-auto pointer-events-none">
            {hud.status === 'MP_WAITING' && (
              <div className="px-5 py-3 bg-[#0d1016]/92 border border-white/20 text-center">
                <div className="font-display text-2xl font-bold tracking-wider text-[#f59e0b] uppercase">
                  Run Finished · {hud.score.toLocaleString()} PTS
                </div>
                <div className="text-xs text-[#cbd5e1] mt-1">
                  Waiting for racers to cross the finish line...
                </div>
              </div>
            )}
            {hud.sectorBanner && (
              <div className="px-5 py-2 bg-[#0d1016]/90 border-y border-[#f59e0b]/60 text-center">
                <span className="font-display text-lg sm:text-2xl font-bold tracking-[0.14em] text-[#f5f2eb] uppercase">
                  {hud.sectorBanner}
                </span>
              </div>
            )}
            {hud.calloutText && (
              <div className="px-3 py-1 bg-[#0d1016]/85">
                <span
                  className={`font-display text-base sm:text-xl font-bold tracking-[0.12em] uppercase ${
                    hud.calloutTone === 'crimson'
                      ? 'text-[#ef4444]'
                      : hud.calloutTone === 'emerald'
                        ? 'text-[#10b981]'
                        : 'text-[#f59e0b]'
                  }`}
                >
                  {hud.calloutText}
                </span>
              </div>
            )}
          </div>

          {/* BOTTOM PERIMETER BAR */}
          <div className="flex flex-col gap-2.5">
            {/* Compact Speed & Nitro Telemetry Row */}
            <div className="flex items-end justify-between gap-4">
              <div className="flex flex-col">
                <div className="flex items-baseline gap-1.5">
                  <span className="font-mono-num text-2xl sm:text-4xl font-bold text-[#f5f2eb] leading-none">
                    {hud.speedKmh}
                  </span>
                  <span className="text-[10px] sm:text-xs font-semibold tracking-widest text-[#94a3b8]">KM/H</span>
                </div>
                <span className="text-[10px] sm:text-[11px] font-medium tracking-[0.12em] text-[#94a3b8] mt-1 uppercase">
                  Near Misses {hud.nearMissCount} · Takedowns {hud.takedowns}
                </span>
              </div>

              <div className="flex flex-col items-end min-w-[130px] sm:min-w-[180px]">
                <div className="flex items-center justify-between w-full text-[10px] sm:text-[11px] font-medium tracking-[0.14em] uppercase">
                  <span className={hud.isNitroActive ? 'text-[#f59e0b]' : 'text-[#94a3b8]'}>
                    {hud.isNitroActive ? 'Nitro Active' : hud.nitro >= 15 ? 'Nitro Ready' : 'Recharging'}
                  </span>
                  <span className="font-mono-num text-[#f5f2eb]">{hud.nitro}%</span>
                </div>
                <div className="w-full h-2.5 bg-white/15 mt-1 overflow-hidden">
                  <div
                    className={`h-full transition-[width] duration-75 ${
                      hud.isNitroActive ? 'bg-[#fef08a]' : 'bg-[#f59e0b]'
                    }`}
                    style={{ width: `${hud.nitro}%` }}
                  />
                </div>
              </div>
            </div>

            {/* Adaptive Mobile Touch Controls (Touch pads default + optional Tilt & Haptics toggles) */}
            {isMobileMode && hud.status === 'PLAYING' && (
              <div className="flex flex-col gap-1.5 pt-1 pointer-events-auto touch-none select-none">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={onToggleTilt}
                      className={`min-h-[34px] px-2.5 text-[10px] font-semibold tracking-wider uppercase border flex items-center gap-1 cursor-pointer whitespace-nowrap ${
                        tiltEnabled
                          ? 'bg-[#f59e0b]/20 border-[#f59e0b]/70 text-[#fcd34d]'
                          : 'bg-[#101319]/90 border-white/20 text-[#94a3b8]'
                      }`}
                    >
                      <Smartphone className="w-3.5 h-3.5" />
                      <span>Tilt {tiltEnabled ? 'On' : 'Off'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={onToggleHaptics}
                      className={`min-h-[34px] px-2.5 text-[10px] font-semibold tracking-wider uppercase border flex items-center gap-1 cursor-pointer whitespace-nowrap ${
                        hapticsEnabled
                          ? 'bg-[#10b981]/20 border-[#10b981]/60 text-[#6ee7b7]'
                          : 'bg-[#101319]/90 border-white/20 text-[#94a3b8]'
                      }`}
                    >
                      <Vibrate className="w-3.5 h-3.5" />
                      <span>Haptics</span>
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={onToggleAutoAccelerate}
                    className={`min-h-[34px] px-2.5 text-[10px] font-semibold tracking-wider uppercase border flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
                      autoAccelerate
                        ? 'bg-[#10b981]/20 border-[#10b981]/60 text-[#6ee7b7]'
                        : 'bg-[#101319]/90 border-white/20 text-[#94a3b8]'
                    }`}
                  >
                    <Gauge className="w-3.5 h-3.5" />
                    <span>Auto-Gas {autoAccelerate ? 'On' : 'Off'}</span>
                  </button>
                </div>

                <div className="flex items-end justify-between gap-3">
                  {/* Left Thumb Zone: Steering Pads */}
                  <div className={`flex items-center gap-2.5 ${tiltEnabled ? 'opacity-65' : ''}`}>
                    <button
                      type="button"
                      aria-label="Steer left"
                      onPointerDown={(e) => {
                        e.preventDefault();
                        onTouchInput({ left: true });
                      }}
                      onPointerUp={() => onTouchInput({ left: false })}
                      onPointerLeave={() => onTouchInput({ left: false })}
                      onPointerCancel={() => onTouchInput({ left: false })}
                      className="h-16 w-16 sm:h-16 sm:w-20 flex items-center justify-center bg-[#101319]/92 border border-white/30 text-[#f5f2eb] active:bg-white/20"
                    >
                      <ChevronLeft className="w-7 h-7" />
                    </button>
                    <button
                      type="button"
                      aria-label="Steer right"
                      onPointerDown={(e) => {
                        e.preventDefault();
                        onTouchInput({ right: true });
                      }}
                      onPointerUp={() => onTouchInput({ right: false })}
                      onPointerLeave={() => onTouchInput({ right: false })}
                      onPointerCancel={() => onTouchInput({ right: false })}
                      className="h-16 w-16 sm:h-16 sm:w-20 flex items-center justify-center bg-[#101319]/92 border border-white/30 text-[#f5f2eb] active:bg-white/20"
                    >
                      <ChevronRight className="w-7 h-7" />
                    </button>
                  </div>

                  {/* Right Thumb Zone: Brake / Gas + Nitro */}
                  <div className="flex items-center gap-2.5">
                    {!autoAccelerate && (
                      <button
                        type="button"
                        aria-label="Accelerate"
                        onPointerDown={(e) => {
                          e.preventDefault();
                          onTouchInput({ up: true });
                        }}
                        onPointerUp={() => onTouchInput({ up: false })}
                        onPointerLeave={() => onTouchInput({ up: false })}
                        onPointerCancel={() => onTouchInput({ up: false })}
                        className="h-16 px-4 flex items-center justify-center bg-[#1b202b]/95 border border-white/30 text-xs font-display font-bold tracking-wider uppercase text-[#f5f2eb] active:bg-white/20"
                      >
                        Gas
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label="Brake"
                      onPointerDown={(e) => {
                        e.preventDefault();
                        onTouchInput({ down: true });
                      }}
                      onPointerUp={() => onTouchInput({ down: false })}
                      onPointerLeave={() => onTouchInput({ down: false })}
                      onPointerCancel={() => onTouchInput({ down: false })}
                      className="h-16 px-3.5 flex items-center justify-center bg-[#101319]/92 border border-white/25 text-xs font-display font-bold tracking-wider uppercase text-[#cbd5e1] active:bg-white/20"
                    >
                      Brake
                    </button>
                    <button
                      type="button"
                      aria-label="Nitro boost"
                      onPointerDown={(e) => {
                        e.preventDefault();
                        onTouchInput({ nitro: true });
                      }}
                      onPointerUp={() => onTouchInput({ nitro: false })}
                      onPointerLeave={() => onTouchInput({ nitro: false })}
                      onPointerCancel={() => onTouchInput({ nitro: false })}
                      className="h-16 px-5 flex items-center justify-center gap-1.5 bg-[#e63946] text-[#f5f2eb] font-display text-base font-bold tracking-wider uppercase active:bg-[#b91c1c]"
                    >
                      <Flame className="w-4 h-4" />
                      <span>Nitro</span>
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* PAUSE MODAL */}
      {hud.status === 'PAUSED' && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="pause-modal-title"
          className="fixed inset-0 z-20 flex items-center justify-center bg-[#090b10]/80 p-6"
        >
          <div className="w-full max-w-sm bg-[#12151d] border border-white/15 p-7 flex flex-col gap-6">
            <div>
              <span className="text-xs font-medium tracking-[0.18em] text-[#94a3b8] uppercase">
                Sector {hud.sector} · {hud.distanceKm.toFixed(2)} km
              </span>
              <h2
                id="pause-modal-title"
                className="font-display text-4xl font-extrabold italic tracking-tight text-[#f5f2eb] mt-1"
              >
                Race Paused
              </h2>
            </div>

            <div className="flex flex-col gap-3">
              <button
                type="button"
                onClick={onResume}
                className="w-full h-11 px-5 bg-[#e63946] hover:bg-[#dc2626] text-[#f5f2eb] font-semibold text-sm tracking-wide flex items-center justify-center gap-2 transition-colors cursor-pointer"
              >
                <Play className="w-4 h-4" />
                <span>Resume</span>
              </button>
              <button
                type="button"
                onClick={onRestart}
                className="w-full h-11 px-5 bg-[#1b202b] hover:bg-[#242b3a] border border-white/15 text-[#f5f2eb] font-medium text-sm flex items-center justify-center gap-2 transition-colors cursor-pointer"
              >
                <RotateCcw className="w-4 h-4" />
                <span>Restart Run</span>
              </button>
              <button
                type="button"
                onClick={onMainMenu}
                className="w-full h-11 px-5 bg-transparent hover:bg-white/5 border border-white/10 text-[#cbd5e1] font-medium text-sm flex items-center justify-center transition-colors cursor-pointer"
              >
                Main Menu
              </button>
            </div>
          </div>
        </div>
      )}

      {/* SOLO GAME OVER MODAL */}
      {hud.status === 'GAME_OVER' && !hud.isMultiplayer && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="gameover-modal-title"
          className="fixed inset-0 z-20 flex items-center justify-center bg-[#090b10]/85 p-4 sm:p-6 overflow-y-auto"
        >
          <div className="w-full max-w-md bg-[#12151d] border border-white/15 p-6 sm:p-8 flex flex-col gap-5 my-auto">
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium tracking-[0.18em] text-[#e63946] uppercase">
                {hud.armor <= 0 ? 'Chassis Wrecked' : 'Clock Expired'} · Sector {hud.sector}
              </span>
              <h2
                id="gameover-modal-title"
                className="font-display text-4xl sm:text-5xl font-extrabold italic tracking-tight text-[#f5f2eb]"
              >
                Run Complete
              </h2>
            </div>

            <div className="border-y border-white/10 py-5 flex flex-col gap-4">
              <div className="flex items-baseline justify-between">
                <span className="text-xs tracking-[0.14em] text-[#94a3b8] uppercase">Final Score</span>
                <div className="flex items-baseline gap-2.5">
                  {hud.isNewBest && (
                    <span className="text-xs font-bold tracking-wider text-[#f59e0b] uppercase">
                      New Best
                    </span>
                  )}
                  <span className="font-mono-num text-3xl font-bold text-[#f5f2eb]">
                    {hud.score.toLocaleString()}
                  </span>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm pt-1">
                <div className="flex items-center justify-between">
                  <span className="text-[#94a3b8]">Distance</span>
                  <span className="font-mono-num font-semibold text-[#f5f2eb]">
                    {hud.distanceKm.toFixed(2)} km
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[#94a3b8]">Peak Speed</span>
                  <span className="font-mono-num font-semibold text-[#f5f2eb]">
                    {hud.peakSpeedKmh} km/h
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[#94a3b8]">Near Misses</span>
                  <span className="font-mono-num font-semibold text-[#f5f2eb]">
                    {hud.nearMissCount}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[#94a3b8]">Takedowns</span>
                  <span className="font-mono-num font-semibold text-[#f5f2eb]">
                    {hud.takedowns}
                  </span>
                </div>
              </div>
            </div>

            {/* Post-Run Credits & Mission Payout */}
            {lastSettlement && (
              <div className="p-3 bg-[#0c0e12] border border-[#f59e0b]/30 flex flex-col gap-1.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-[#cbd5e1]">
                    <Coins className="w-3.5 h-3.5 text-[#f59e0b]" />
                    <span>Run Earnings</span>
                  </span>
                  <div className="flex items-center gap-2.5 font-mono-num font-bold">
                    <span className="text-[#f59e0b]">+{lastSettlement.totalCreditsEarned} CR</span>
                    <span className="text-[#10b981]">+{lastSettlement.xpEarned} XP</span>
                  </div>
                </div>
                {lastSettlement.completedMissions.length > 0 && (
                  <div className="text-[11px] text-[#10b981]">
                    Missions cleared: {lastSettlement.completedMissions.join(' · ')} (+
                    {lastSettlement.missionCredits} CR)
                  </div>
                )}
              </div>
            )}

            {/* Global Leaderboard Submission Status */}
            {authUser ? (
              <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 bg-[#0c0e12] border border-white/10 text-xs">
                <span className={`inline-flex items-center gap-1 flex-wrap ${scoreError ? 'text-[#fca5a5]' : 'text-[#cbd5e1]'}`}>
                  {scoreSaved ? (
                    <>
                      <span>Score recorded for</span>
                      <DriverIdentity
                        username={authUser.username}
                        isFounder={authUser.isFounder}
                        compact
                        nameClassName="font-semibold text-[#f5f2eb]"
                      />
                    </>
                  ) : scoreError ? (
                    scoreError
                  ) : (
                    'Recording score...'
                  )}
                </span>
                <div className="flex items-center gap-3">
                  {!scoreSaved &&
                    scoreError &&
                    onRetrySaveScore &&
                    isRetryableRunError(scoreErrorCode) && (
                      <button
                        type="button"
                        onClick={onRetrySaveScore}
                        className="text-[#e63946] hover:underline font-semibold cursor-pointer whitespace-nowrap"
                      >
                        Retry
                      </button>
                    )}
                  <button
                    type="button"
                    onClick={onOpenLeaderboard}
                    className="text-[#f59e0b] hover:underline font-semibold flex items-center gap-1 cursor-pointer whitespace-nowrap"
                  >
                    <Trophy className="w-3.5 h-3.5" />
                    <span>View Board</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 bg-[#0c0e12] border border-white/10 text-xs">
                <span className="text-[#94a3b8]">
                  {isOffline ? 'Playing Offline · Guest Mode' : 'Playing as Guest'}
                </span>
                <button
                  type="button"
                  onClick={onOpenAuthForScore}
                  className="text-[#f59e0b] hover:underline font-semibold flex items-center gap-1 cursor-pointer whitespace-nowrap"
                >
                  <UserCheck className="w-3.5 h-3.5" />
                  <span>Sign In to Save Score</span>
                </button>
              </div>
            )}

            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={onRestart}
                className="flex-1 h-12 px-5 bg-[#e63946] hover:bg-[#dc2626] text-[#f5f2eb] font-semibold text-sm tracking-wide flex items-center justify-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
              >
                <RotateCcw className="w-4 h-4" />
                <span>Play Again</span>
              </button>
              <button
                type="button"
                onClick={onMainMenu}
                className="h-12 px-5 bg-[#1b202b] hover:bg-[#242b3a] border border-white/15 text-[#cbd5e1] font-medium text-sm flex items-center justify-center transition-colors cursor-pointer whitespace-nowrap"
              >
                Main Menu
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
