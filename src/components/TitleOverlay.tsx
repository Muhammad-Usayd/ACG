import {
  Coins,
  Ghost,
  HelpCircle,
  LogOut,
  Pencil,
  Play,
  Target,
  Trophy,
  User,
  Users,
  Volume2,
  VolumeX,
  Wrench,
} from 'lucide-react';
import {
  AuthUser,
  CAR_SPECS,
  CarCustomization,
  CarSpec,
  SOLO_GAME_MODES,
  SoloGameMode,
  getEffectiveMaxSpeedKmh,
} from '../game/types';
import { DriverAvatar } from './DriverAvatar';
import { DriverIdentity } from './DriverIdentity';
import { CarSpotlightSvg, TitleLogo } from './TitleLogo';

export interface TitleOverlayProps {
  highScore: number;
  rankTitle: string;
  rankColor: string;
  completedMissionCount: number;
  totalMissionCount: number;
  credits: number;
  authUser: AuthUser | null;
  isMuted: boolean;
  activeSpec: CarSpec;
  activeClassLabel: string;
  activeCustom: CarCustomization;
  effectiveMaxSpeedKmh: number;
  speedRating: number;
  handlingRating: number;
  armorRating: number;
  maxArmor: number;
  soloMode: SoloGameMode;
  ghostEnabled: boolean;
  ghostLoading: boolean;
  ghostUsername: string | null;
  onOpenMissions: () => void;
  onOpenLeaderboard: () => void;
  onOpenProfile: () => void;
  onSignOut: () => void;
  onOpenAuth: () => void;
  onToggleMute: () => void;
  onOpenHelp: () => void;
  onOpenGarage: () => void;
  onSelectSoloMode: (mode: SoloGameMode) => void;
  onStartSolo: () => void;
  onOpenMultiplayer: () => void;
  onToggleGhost: () => void;
}

export function TitleOverlay({
  highScore,
  rankTitle,
  rankColor,
  completedMissionCount,
  totalMissionCount,
  credits,
  authUser,
  isMuted,
  activeSpec,
  activeClassLabel,
  activeCustom,
  effectiveMaxSpeedKmh,
  speedRating,
  handlingRating,
  armorRating,
  maxArmor,
  soloMode,
  ghostEnabled,
  ghostLoading,
  ghostUsername,
  onOpenMissions,
  onOpenLeaderboard,
  onOpenProfile,
  onSignOut,
  onOpenAuth,
  onToggleMute,
  onOpenHelp,
  onOpenGarage,
  onSelectSoloMode,
  onStartSolo,
  onOpenMultiplayer,
  onToggleGhost,
}: TitleOverlayProps) {
  return (
    <div className="fixed inset-0 z-10 flex flex-col justify-between p-4 sm:p-8 lg:p-12 pt-safe pb-safe bg-gradient-to-r from-[#090b10]/94 via-[#090b10]/74 to-[#090b10]/25 overflow-y-auto">
      <div className="flex flex-wrap items-center justify-between gap-2.5 shrink-0">
        <div className="flex flex-wrap items-center gap-2.5 text-xs font-medium tracking-[0.14em] text-[#cbd5e1] uppercase">
          {highScore > 0 ? (
            <span>
              Best · <strong className="font-mono-num text-[#f59e0b]">{highScore.toLocaleString()}</strong>
            </span>
          ) : (
            <span>{CAR_SPECS.length} Vehicles · 4 Biomes</span>
          )}
          <span className="text-white/25">·</span>
          <span style={{ color: rankColor }} className="font-semibold">
            {rankTitle}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onOpenMissions}
            className="min-h-[44px] px-3.5 border border-white/15 bg-[#101319]/90 hover:border-white/35 text-xs font-semibold text-[#f5f2eb] flex items-center gap-2 cursor-pointer whitespace-nowrap"
          >
            <Target className="w-4 h-4 text-[#e63946]" />
            <span>Missions ({completedMissionCount}/{totalMissionCount})</span>
            <span className="font-mono-num text-[#f59e0b] flex items-center gap-1">
              <Coins className="w-3.5 h-3.5" />
              {credits.toLocaleString()}
            </span>
          </button>

          <button
            type="button"
            onClick={onOpenLeaderboard}
            className="min-h-[44px] px-3.5 border border-white/15 bg-[#101319]/90 hover:border-white/35 text-xs font-semibold text-[#f5f2eb] flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <Trophy className="w-4 h-4 text-[#f59e0b]" />
            <span>Leaderboard</span>
          </button>

          {authUser ? (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={onOpenProfile}
                title="Edit profile"
                aria-label="Edit profile"
                className="min-h-[44px] px-3 border border-white/15 bg-[#171c26] hover:border-white/35 text-xs font-semibold text-[#f5f2eb] flex items-center gap-2 cursor-pointer whitespace-nowrap"
              >
                <DriverAvatar
                  avatar={authUser.avatar}
                  username={authUser.username}
                  sizeClass="w-6 h-6"
                />
                <DriverIdentity
                  username={authUser.username}
                  isFounder={authUser.isFounder}
                  compact
                />
                <Pencil className="w-3 h-3 text-[#94a3b8] shrink-0" />
              </button>
              <button
                type="button"
                onClick={onSignOut}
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
              onClick={onOpenAuth}
              className="min-h-[44px] px-3.5 border border-white/15 bg-[#101319]/90 hover:border-white/35 text-xs font-semibold text-[#f5f2eb] flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <User className="w-4 h-4 text-[#cbd5e1]" />
              <span>Sign In</span>
            </button>
          )}

          <button
            type="button"
            onClick={onToggleMute}
            aria-label={isMuted ? 'Unmute audio' : 'Mute audio'}
            className="min-h-[44px] min-w-[44px] flex items-center justify-center border border-white/15 bg-[#101319]/90 text-[#f5f2eb] hover:border-white/35 transition-colors cursor-pointer"
          >
            {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
          </button>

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

      <div className="w-full max-w-2xl flex flex-col gap-4 sm:gap-5 my-auto py-3">
        <TitleLogo />

        <div className="bg-[#10131a]/92 border border-white/15 p-4 sm:p-5 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-4">
          <div className="flex items-center justify-center bg-[#090b10]/70 border border-white/10 px-4 py-2.5 sm:w-56 shrink-0">
            <CarSpotlightSvg
              spec={activeSpec}
              customization={activeCustom}
              className="w-full max-w-[200px] h-auto"
            />
          </div>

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
                {getEffectiveMaxSpeedKmh(effectiveMaxSpeedKmh, activeCustom)}{' '}
                <span className="text-[10px] text-[#94a3b8]">KM/H</span>
              </span>
            </div>

            <div className="grid grid-cols-3 gap-3 text-[10px] text-[#94a3b8]">
              <div className="flex flex-col gap-1">
                <span>SPD</span>
                <div className="flex gap-0.5">
                  {[1, 2, 3, 4, 5].map((n) => (
                    <span
                      key={n}
                      className={`flex-1 h-1.5 ${n <= speedRating ? 'bg-[#f5f2eb]' : 'bg-white/15'}`}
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
                      className={`flex-1 h-1.5 ${n <= handlingRating ? 'bg-[#f59e0b]' : 'bg-white/15'}`}
                    />
                  ))}
                </div>
              </div>
              <div className="flex flex-col gap-1">
                <span>ARM ({maxArmor})</span>
                <div className="flex gap-0.5">
                  {[1, 2, 3, 4, 5].map((n) => (
                    <span
                      key={n}
                      className={`flex-1 h-1.5 ${n <= armorRating ? 'bg-[#e63946]' : 'bg-white/15'}`}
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
                onClick={onOpenGarage}
                className="min-h-[42px] px-4 bg-[#1b202b] hover:bg-[#252d3d] border border-white/20 text-xs font-semibold text-[#f5f2eb] flex items-center gap-2 cursor-pointer whitespace-nowrap"
              >
                <Wrench className="w-3.5 h-3.5 text-[#f59e0b]" />
                <span>Garage &amp; Tune</span>
              </button>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 p-1 bg-[#10131a]/92 border border-white/15">
          {SOLO_GAME_MODES.map((m) => {
            const active = soloMode === m.id;
            return (
              <button
                key={m.id}
                type="button"
                onClick={() => onSelectSoloMode(m.id)}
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

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={onStartSolo}
            className="flex-1 sm:flex-none min-h-[48px] px-7 bg-[#e63946] hover:bg-[#dc2626] text-[#f5f2eb] font-display text-xl font-bold tracking-[0.08em] uppercase flex items-center justify-center gap-2.5 transition-colors cursor-pointer whitespace-nowrap"
          >
            <Play className="w-4 h-4 fill-current" />
            <span>Start Solo</span>
          </button>
          <button
            type="button"
            onClick={onOpenMultiplayer}
            className="flex-1 sm:flex-none min-h-[48px] px-6 bg-[#171c26] hover:bg-[#222938] border border-white/20 text-[#f5f2eb] font-display text-xl font-bold tracking-[0.06em] uppercase flex items-center justify-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
          >
            <Users className="w-4 h-4 text-[#f59e0b]" />
            <span>Multiplayer</span>
          </button>
          <button
            type="button"
            onClick={onToggleGhost}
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
                  : ghostUsername
                    ? `Ghost: @${ghostUsername}`
                    : 'Ghost: Ready'}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
