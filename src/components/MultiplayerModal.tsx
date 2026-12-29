import React, { useState } from 'react';
import { X, Users, Copy, Check, Play, LogOut, Trophy, Wrench, Globe } from 'lucide-react';
import {
  AuthUser,
  CarCustomization,
  CarSpecId,
  CarUpgrades,
  MultiplayerStanding,
  RoomSnapshot,
  RunSettlementResult,
  SOLO_GAME_MODES,
  SoloGameMode,
  computeUpgradedSpec,
  getCarSpec,
} from '../game/types';
import { MiniCarPreview } from './TitleLogo';
import { DriverAvatar } from './DriverAvatar';
import { DriverIdentity } from './DriverIdentity';

interface MultiplayerModalProps {
  authUser: AuthUser;
  selectedCar: CarSpecId;
  activeCustomization: CarCustomization;
  activeUpgrades?: CarUpgrades;
  selectedQuickMode: SoloGameMode;
  room: RoomSnapshot | null;
  standings: MultiplayerStanding[] | null;
  lastSettlement?: RunSettlementResult | null;
  wsError: string | null;
  wsConnected: boolean;
  onSelectQuickMode: (mode: SoloGameMode) => void;
  onQuickMatch: (mode: SoloGameMode) => void;
  onCreateRoom: (mode: SoloGameMode) => void;
  onJoinRoom: (code: string) => void;
  onChangeRoomMode: (mode: SoloGameMode) => void;
  onLeaveRoom: () => void;
  onOpenGarage: () => void;
  onToggleReady: () => void;
  onStartRace: () => void;
  onRematch: () => void;
  onClose: () => void;
}

export const MultiplayerModal: React.FC<MultiplayerModalProps> = ({
  authUser,
  selectedCar,
  activeCustomization,
  activeUpgrades,
  selectedQuickMode,
  room,
  standings,
  lastSettlement,
  wsError,
  wsConnected,
  onSelectQuickMode,
  onQuickMatch,
  onCreateRoom,
  onJoinRoom,
  onChangeRoomMode,
  onLeaveRoom,
  onOpenGarage,
  onToggleReady,
  onStartRace,
  onRematch,
  onClose,
}) => {
  const [joinCode, setJoinCode] = useState('');
  const [copied, setCopied] = useState(false);

  const isHost = room ? room.hostUserId === authUser.id : false;
  const selfPlayer = room?.players.find((p) => p.userId === authUser.id);
  const currentSpec = getCarSpec(selfPlayer?.carSpec ?? selectedCar);
  const effectiveSpec = computeUpgradedSpec(currentSpec, selfPlayer?.upgrades ?? activeUpgrades);
  const currentCustom = selfPlayer?.customization ?? activeCustomization;

  const handleCopyInvite = async () => {
    if (!room) return;
    const inviteUrl = `${window.location.origin}/?room=${room.code}`;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore if clipboard blocked
    }
  };

  const handleJoinSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = joinCode.trim().toUpperCase();
    if (cleaned.length >= 4) {
      onJoinRoom(cleaned);
    }
  };

  if (standings && room) {
    const modeLabel = SOLO_GAME_MODES.find((m) => m.id === room.gameMode)?.label ?? 'Classic';
    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="mp-podium-title"
        className="fixed inset-0 z-30 flex items-center justify-center bg-[#090b10]/88 p-4 sm:p-6 overflow-y-auto"
      >
        <div className="w-full max-w-xl bg-[#12151d] border border-white/15 p-5 sm:p-8 flex flex-col gap-5 my-auto">
          <div className="flex items-start justify-between gap-4">
            <div className="flex items-center gap-3">
              <div className="h-10 w-10 bg-[#f59e0b]/15 border border-[#f59e0b]/40 flex items-center justify-center text-[#f59e0b]">
                <Trophy className="w-5 h-5" />
              </div>
              <div>
                <span className="text-[11px] font-medium tracking-[0.16em] text-[#94a3b8] uppercase">
                  Room {room.code} · {modeLabel} · Final Results
                </span>
                <h2
                  id="mp-podium-title"
                  className="font-display text-3xl sm:text-4xl font-extrabold italic tracking-tight text-[#f5f2eb]"
                >
                  Race Podium
                </h2>
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-2">
            {standings.map((s) => {
              const isMe = s.userId === authUser.id;
              const carName = getCarSpec(s.carSpec).name;
              return (
                <div
                  key={s.userId}
                  className={`p-3.5 border flex items-center justify-between gap-3 ${
                    isMe
                      ? 'bg-[#e63946]/15 border-[#e63946]'
                      : 'bg-[#0c0e12] border-white/10'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <span
                      className={`font-mono-num text-xl font-bold w-8 shrink-0 ${
                        s.rank === 1 ? 'text-[#f59e0b]' : 'text-[#cbd5e1]'
                      }`}
                    >
                      #{s.rank}
                    </span>
                    <div className="min-w-0">
                      <div className="font-semibold text-sm text-[#f5f2eb] flex items-center gap-1.5 flex-wrap">
                        <DriverIdentity username={s.username} isFounder={s.isFounder} compact />
                        {isMe && <span className="text-xs text-[#f59e0b] font-semibold">· You</span>}
                      </div>
                      <div className="text-xs text-[#94a3b8]">
                        {carName} · {s.distanceKm.toFixed(2)} km · {s.peakSpeedKmh} km/h
                      </div>
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="font-mono-num text-lg font-bold text-[#f5f2eb]">
                      {s.score.toLocaleString()}
                    </div>
                    <div className="text-[10px] uppercase tracking-wider text-[#94a3b8]">
                      {s.wrecked ? 'Wrecked' : 'Finished'}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {lastSettlement && (
            <div className="p-3 bg-[#0c0e12] border border-[#f59e0b]/35 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-[#cbd5e1]">
                Payout: <strong className="font-mono-num text-[#f59e0b]">+{lastSettlement.totalCreditsEarned} CR</strong> ·{' '}
                <strong className="font-mono-num text-[#10b981]">+{lastSettlement.xpEarned} XP</strong>
              </span>
              {lastSettlement.completedMissions.length > 0 && (
                <span className="text-[#10b981] font-semibold">
                  Completed: {lastSettlement.completedMissions.join(', ')}
                </span>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3 pt-1">
            {isHost ? (
              <button
                type="button"
                onClick={onRematch}
                className="flex-1 min-h-[48px] px-5 bg-[#e63946] hover:bg-[#dc2626] text-[#f5f2eb] font-display text-lg font-bold tracking-wider uppercase flex items-center justify-center gap-2 cursor-pointer"
              >
                <Play className="w-4 h-4 fill-current" />
                <span>Back to Lobby</span>
              </button>
            ) : (
              <div className="flex-1 min-h-[48px] px-4 bg-[#181c26] border border-white/10 text-xs text-[#cbd5e1] flex items-center justify-center text-center">
                Waiting for host to start rematch...
              </div>
            )}
            <button
              type="button"
              onClick={onLeaveRoom}
              className="min-h-[48px] px-5 bg-[#1b202b] hover:bg-[#242b3a] border border-white/15 text-[#cbd5e1] text-sm font-medium flex items-center gap-2 cursor-pointer"
            >
              <LogOut className="w-4 h-4" />
              <span>Leave</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (room && room.status === 'COUNTDOWN') {
    const modeLabel = SOLO_GAME_MODES.find((m) => m.id === room.gameMode)?.label ?? 'Classic';
    return (
      <div className="fixed inset-0 z-30 flex items-center justify-center bg-[#090b10]/80 p-6">
        <div className="flex flex-col items-center text-center gap-3">
          <span className="text-xs font-medium tracking-[0.2em] text-[#f59e0b] uppercase">
            Room {room.code} · {modeLabel} · Track Synchronized
          </span>
          <div className="font-display text-8xl sm:text-9xl font-extrabold italic text-[#f5f2eb] leading-none">
            {room.countdownValue > 0 ? room.countdownValue : 'GO'}
          </div>
          <span className="text-sm text-[#cbd5e1]">
            {room.players.length} {room.players.length === 1 ? 'racer' : 'racers'} on the grid
          </span>
        </div>
      </div>
    );
  }

  if (room && room.status === 'RACING') {
    const modeLabel = SOLO_GAME_MODES.find((m) => m.id === room.gameMode)?.label ?? 'Classic';
    const sortedPlayers = [...room.players].sort((a, b) => b.distanceKm - a.distanceKm);
    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="mp-live-title"
        className="fixed inset-0 z-30 flex items-center justify-center bg-[#090b10]/88 p-4 sm:p-6 overflow-y-auto"
      >
        <div className="w-full max-w-xl bg-[#12151d] border border-white/15 p-5 sm:p-7 flex flex-col gap-4 my-auto">
          <div className="flex items-start justify-between gap-4">
            <div>
              <span className="text-[11px] font-medium tracking-[0.16em] text-[#f59e0b] uppercase">
                Room {room.code} · {modeLabel} · Race In Progress
              </span>
              <h2
                id="mp-live-title"
                className="font-display text-3xl sm:text-4xl font-extrabold italic tracking-tight text-[#f5f2eb] mt-1"
              >
                Live Race
              </h2>
            </div>
            <button
              type="button"
              onClick={onLeaveRoom}
              className="min-h-[44px] px-3.5 border border-white/15 bg-[#181c26] text-xs font-medium text-[#cbd5e1] hover:text-white flex items-center gap-1.5 cursor-pointer shrink-0"
            >
              <LogOut className="w-4 h-4" />
              <span>Leave</span>
            </button>
          </div>
          {wsError && (
            <div className="text-xs text-[#fde68a] bg-[#f59e0b]/15 border border-[#f59e0b]/40 px-3 py-2">
              {wsError}
            </div>
          )}
          <div className="flex flex-col gap-2">
            {sortedPlayers.map((p, idx) => (
              <div
                key={p.userId}
                className="px-3.5 py-2.5 bg-[#0c0e12] border border-white/10 flex items-center justify-between gap-3"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="font-mono-num text-sm font-bold text-[#94a3b8] w-6">#{idx + 1}</span>
                  <DriverAvatar avatar={p.avatar} username={p.username} sizeClass="w-7 h-7" />
                  <DriverIdentity username={p.username} isFounder={p.isFounder} compact />
                </div>
                <span className="font-mono-num text-xs text-[#cbd5e1] shrink-0">
                  {p.distanceKm.toFixed(2)} km · {p.score.toLocaleString()} pts
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (room && room.status === 'LOBBY') {
    const modeLabel = SOLO_GAME_MODES.find((m) => m.id === room.gameMode)?.label ?? 'Classic';
    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="mp-lobby-title"
        className="fixed inset-0 z-30 flex items-center justify-center bg-[#090b10]/88 p-3 sm:p-6 overflow-y-auto"
      >
        <div className="w-full max-w-2xl bg-[#12151d] border border-white/15 p-5 sm:p-7 flex flex-col gap-4 my-auto">
          <div className="flex items-start justify-between gap-4">
            <div>
              <span className="text-[11px] font-medium tracking-[0.16em] text-[#94a3b8] uppercase">
                {room.isPublic ? 'Public Quick Match' : 'Private Room'} · {room.players.length}/4 Racers
              </span>
              <div className="flex flex-wrap items-baseline gap-3 mt-1">
                <h2
                  id="mp-lobby-title"
                  className="font-display text-3xl sm:text-4xl font-extrabold italic tracking-tight text-[#f5f2eb]"
                >
                  Grid Lobby
                </h2>
                <span className="font-mono-num text-xl font-bold text-[#f59e0b] tracking-widest">
                  {room.code}
                </span>
              </div>
            </div>
            <button
              type="button"
              onClick={onLeaveRoom}
              className="min-h-[44px] px-3.5 border border-white/15 bg-[#181c26] text-xs font-medium text-[#cbd5e1] hover:text-white flex items-center gap-1.5 cursor-pointer shrink-0"
            >
              <LogOut className="w-4 h-4" />
              <span>Leave</span>
            </button>
          </div>

          {/* Room Rules / Mode Selector */}
          <div className="p-3 bg-[#0c0e12] border border-white/12 flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium tracking-[0.14em] text-[#94a3b8] uppercase">
                Race Ruleset
              </span>
              <span className="text-xs font-semibold text-[#f59e0b]">{modeLabel}</span>
            </div>
            {isHost ? (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                {SOLO_GAME_MODES.map((m) => {
                  const active = room.gameMode === m.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => onChangeRoomMode(m.id)}
                      className={`min-h-[38px] px-2.5 text-xs font-semibold border transition-colors cursor-pointer whitespace-nowrap ${
                        active
                          ? 'bg-[#e63946] border-[#e63946] text-[#f5f2eb]'
                          : 'bg-[#151923] border-white/10 text-[#cbd5e1] hover:border-white/25'
                      }`}
                    >
                      {m.label}
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs text-[#94a3b8]">
                Host selected <strong className="text-[#f5f2eb]">{modeLabel}</strong> rules for this race.
              </p>
            )}
          </div>

          <div className="p-3.5 bg-[#0c0e12] border border-white/12 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-xs font-semibold text-[#f5f2eb]">
                {room.isPublic ? 'Public Matchmaking Lobby' : 'Invite Friends to Race'}
              </div>
              <div className="text-[11px] text-[#94a3b8] truncate">
                {room.isPublic && room.players.length < 2
                  ? 'Waiting for at least 2 drivers to join — share code '
                  : 'Share room code '}
                <strong className="font-mono-num text-[#f59e0b]">{room.code}</strong>
                {!room.isPublic ? ' or copy the direct invite link.' : '.'}
              </div>
            </div>
            <button
              type="button"
              onClick={handleCopyInvite}
              className="min-h-[44px] px-4 bg-[#1b202b] hover:bg-[#252c3b] border border-white/20 text-xs font-semibold text-[#f5f2eb] flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap shrink-0"
            >
              {copied ? <Check className="w-4 h-4 text-[#10b981]" /> : <Copy className="w-4 h-4" />}
              <span>{copied ? 'Invite Link Copied' : 'Copy Invite Link'}</span>
            </button>
          </div>

          <div className="flex flex-col gap-2">
            <span className="text-[11px] font-medium tracking-[0.16em] text-[#94a3b8] uppercase">
              Starting Grid
            </span>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {room.players.map((p) => {
                const spec = getCarSpec(p.carSpec);
                const isRoomHost = p.userId === room.hostUserId;
                const isMe = p.userId === authUser.id;
                return (
                  <div
                    key={p.userId}
                    className={`p-3 border flex items-center justify-between gap-3 ${
                      isMe ? 'bg-[#171c26] border-[#e63946]/70' : 'bg-[#0c0e12] border-white/10'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <DriverAvatar avatar={p.avatar} username={p.username} sizeClass="w-7 h-7" />
                      <MiniCarPreview spec={spec} customization={p.customization} />
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-[#f5f2eb]">
                          <DriverIdentity username={p.username} isFounder={p.isFounder} compact />
                        </div>
                        <div className="text-[11px] text-[#94a3b8]">
                          {spec.name} {isRoomHost ? '· Host' : ''}
                        </div>
                      </div>
                    </div>
                    <span
                      className={`text-[10px] font-bold tracking-wider uppercase shrink-0 ${
                        p.ready || isRoomHost ? 'text-[#10b981]' : 'text-[#94a3b8]'
                      }`}
                    >
                      {isRoomHost ? 'Host' : p.ready ? 'Ready' : 'Waiting'}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Selected Vehicle & Garage Button */}
          <div className="p-3.5 bg-[#0c0e12] border border-white/12 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <MiniCarPreview spec={currentSpec} customization={currentCustom} />
              <div>
                <div className="text-xs text-[#94a3b8] uppercase tracking-wider">Your Vehicle</div>
                <div className="font-display text-lg font-bold text-[#f5f2eb] leading-tight">
                  {currentSpec.name} · {effectiveSpec.maxSpeedKmh} km/h
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={onOpenGarage}
              className="min-h-[44px] px-4 bg-[#171c26] hover:bg-[#222938] border border-white/20 text-xs font-semibold text-[#f5f2eb] flex items-center gap-2 cursor-pointer whitespace-nowrap"
            >
              <Wrench className="w-3.5 h-3.5 text-[#f59e0b]" />
              <span>Change / Tune</span>
            </button>
          </div>

          {wsError && (
            <div className="text-xs text-[#fca5a5] bg-[#ef4444]/15 border border-[#ef4444]/40 px-3 py-2">
              {wsError}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            {isHost ? (
              <>
                <span className="text-xs text-[#94a3b8]">
                  {room.isPublic && room.players.length >= 2
                    ? 'Auto-launching shortly or click Start Race now.'
                    : room.players.length < 2
                      ? 'At least 2 drivers are required to start — share the invite link.'
                      : 'All players share the same curving highway seed.'}
                </span>
                <button
                  type="button"
                  onClick={onStartRace}
                  disabled={room.players.length < 2}
                  className="min-h-[48px] px-7 bg-[#e63946] hover:bg-[#dc2626] disabled:bg-[#3f2026] disabled:text-[#f5f2eb]/50 disabled:cursor-not-allowed text-[#f5f2eb] font-display text-xl font-bold tracking-wider uppercase flex items-center gap-2 cursor-pointer whitespace-nowrap"
                >
                  <Play className="w-4 h-4 fill-current" />
                  <span>Start Race</span>
                </button>
              </>
            ) : (
              <>
                <span className="text-xs text-[#94a3b8]">
                  {room.isPublic
                    ? 'Race launches automatically once grid fills or mark ready.'
                    : 'Waiting for the room host to start the countdown.'}
                </span>
                <button
                  type="button"
                  onClick={onToggleReady}
                  className={`min-h-[48px] px-7 font-display text-xl font-bold tracking-wider uppercase cursor-pointer whitespace-nowrap ${
                    selfPlayer?.ready
                      ? 'bg-[#10b981] text-[#090b10]'
                      : 'bg-[#e63946] hover:bg-[#dc2626] text-[#f5f2eb]'
                  }`}
                >
                  {selfPlayer?.ready ? 'Ready!' : 'Mark Ready'}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="mp-hub-title"
      className="fixed inset-0 z-30 flex items-center justify-center bg-[#090b10]/88 p-4 sm:p-6 overflow-y-auto"
    >
      <div className="w-full max-w-md bg-[#12151d] border border-white/15 p-6 sm:p-8 flex flex-col gap-5 my-auto">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-3">
            <DriverAvatar avatar={authUser.avatar} username={authUser.username} sizeClass="w-10 h-10" iconClass="w-5 h-5 text-[#e63946]" />
            <div>
              <span className="text-[11px] font-medium tracking-[0.16em] text-[#94a3b8] uppercase flex items-center gap-1.5 flex-wrap">
                <DriverIdentity
                  username={authUser.username}
                  isFounder={authUser.isFounder}
                  compact
                  nameClassName="normal-case text-[#cbd5e1]"
                />
                <span>· Live Rooms</span>
              </span>
              <h2
                id="mp-hub-title"
                className="font-display text-3xl sm:text-4xl font-extrabold italic tracking-tight text-[#f5f2eb]"
              >
                Multiplayer
              </h2>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close multiplayer hub"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center border border-white/15 bg-[#181c26] text-[#cbd5e1] hover:text-white cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <p className="text-xs sm:text-sm text-[#cbd5e1] leading-relaxed">
          Jump into a <strong className="text-[#f5f2eb]">Public Quick Match</strong> in your chosen ruleset, create a private room for friends, or enter a room code.
        </p>

        {/* Mode selector for new rooms / quick match */}
        <div className="flex flex-col gap-1.5">
          <span className="text-[11px] font-medium tracking-[0.14em] text-[#94a3b8] uppercase">
            Select Ruleset
          </span>
          <div className="grid grid-cols-2 gap-1.5">
            {SOLO_GAME_MODES.map((m) => {
              const active = selectedQuickMode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => onSelectQuickMode(m.id)}
                  className={`min-h-[40px] px-3 text-left border transition-colors cursor-pointer ${
                    active
                      ? 'bg-[#e63946] border-[#e63946] text-[#f5f2eb]'
                      : 'bg-[#0c0e12] border-white/12 text-[#cbd5e1] hover:border-white/25'
                  }`}
                >
                  <div className="text-xs font-bold leading-tight">{m.label}</div>
                  <div className={`text-[10px] ${active ? 'text-white/85' : 'text-[#94a3b8]'}`}>
                    {m.shortNote}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {!wsConnected && (
          <div
            role="status"
            aria-live="polite"
            className="text-xs text-[#f59e0b] bg-[#f59e0b]/10 border border-[#f59e0b]/30 px-3 py-2 flex items-center gap-2"
          >
            <span className="w-2 h-2 bg-[#f59e0b] animate-pulse shrink-0" />
            <span>Connecting to multiplayer server...</span>
          </div>
        )}

        {wsError && (
          <div role="alert" className="text-xs text-[#fca5a5] bg-[#ef4444]/15 border border-[#ef4444]/40 px-3 py-2">
            {wsError}
          </div>
        )}

        <div className="flex flex-col gap-2.5">
          <button
            type="button"
            disabled={!wsConnected}
            onClick={() => onQuickMatch(selectedQuickMode)}
            className="h-12 px-6 bg-[#e63946] hover:bg-[#dc2626] disabled:opacity-50 text-[#f5f2eb] font-display text-xl font-bold tracking-wider uppercase flex items-center justify-center gap-2 transition-colors cursor-pointer"
          >
            <Globe className="w-4 h-4" />
            <span>Public Quick Match</span>
          </button>

          <button
            type="button"
            disabled={!wsConnected}
            onClick={() => onCreateRoom(selectedQuickMode)}
            className="h-11 px-6 bg-[#181c26] hover:bg-[#222836] disabled:opacity-50 border border-white/20 text-[#f5f2eb] font-display text-lg font-bold tracking-wider uppercase flex items-center justify-center gap-2 transition-colors cursor-pointer"
          >
            <Users className="w-4 h-4 text-[#f59e0b]" />
            <span>Create Friend Room</span>
          </button>
        </div>

        <div className="border-t border-white/10 pt-4">
          <form onSubmit={handleJoinSubmit} className="flex flex-col gap-3">
            <span className="text-xs font-medium text-[#cbd5e1]">Join with Room Code</span>
            <div className="flex gap-2">
              <input
                type="text"
                value={joinCode}
                onChange={(e) => setJoinCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))}
                placeholder="e.g. K9X4M2"
                maxLength={8}
                className="flex-1 h-11 px-3.5 bg-[#0c0e12] border border-white/15 text-[#f5f2eb] font-mono-num text-sm tracking-widest uppercase focus:outline-none focus:border-[#e63946]"
              />
              <button
                type="submit"
                disabled={!wsConnected || joinCode.trim().length < 4}
                className="h-11 px-5 bg-[#1b202b] hover:bg-[#252c3b] disabled:opacity-45 border border-white/15 text-sm font-semibold text-[#f5f2eb] cursor-pointer whitespace-nowrap"
              >
                Join
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
};
