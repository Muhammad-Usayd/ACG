import React, { useState } from 'react';
import { X, Target, Award, CheckCircle2, Coins, ShieldAlert, Flame, Route, Trophy, Crown } from 'lucide-react';
import {
  CAREER_RANKS,
  DriverStats,
  GRANDMASTER_MODE_TARGETS,
  GRANDMASTER_RANK,
  MissionProgressView,
  ModeBestScores,
  getCareerRankInfo,
  hasMetGrandmasterScore,
} from '../game/types';

interface MissionsCareerModalProps {
  credits: number;
  careerXp: number;
  stats: DriverStats;
  missions: MissionProgressView[];
  isGrandmaster: boolean;
  unlockedCount: number;
  totalCars: number;
  modeBestScores: ModeBestScores;
  isGuest: boolean;
  onOpenAuth: () => void;
  onClose: () => void;
}

export const MissionsCareerModal: React.FC<MissionsCareerModalProps> = ({
  credits,
  careerXp,
  stats,
  missions,
  isGrandmaster,
  unlockedCount,
  totalCars,
  modeBestScores,
  isGuest,
  onOpenAuth,
  onClose,
}) => {
  const [tab, setTab] = useState<'missions' | 'career'>('missions');
  const rankInfo = getCareerRankInfo(careerXp, isGrandmaster);
  const allCarsUnlocked = unlockedCount >= totalCars;
  const anyScoreTargetMet = hasMetGrandmasterScore(modeBestScores);
  const dailyMissions = missions.filter((m) => m.cadence === 'daily');
  const weeklyMissions = missions.filter((m) => m.cadence === 'weekly');

  const renderMissionCard = (m: MissionProgressView) => {
    const pct = Math.min(100, Math.round((m.progress / Math.max(1, m.target)) * 100));
    const displayProgress =
      m.metric === 'distanceKm' ? Number(m.progress.toFixed(1)) : Math.floor(m.progress);
    return (
      <div
        key={m.id}
        className={`p-3.5 border flex flex-col gap-2 ${
          m.completed
            ? 'bg-[#10b981]/10 border-[#10b981]/40'
            : 'bg-[#0c0e12] border-white/12'
        }`}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="font-semibold text-sm text-[#f5f2eb]">{m.title}</span>
              {m.completed && (
                <span className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-[#10b981]">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>Done</span>
                </span>
              )}
            </div>
            <p className="text-xs text-[#94a3b8] mt-0.5">{m.description}</p>
          </div>
          <div className="shrink-0 text-right">
            <span className="font-mono-num text-xs font-bold text-[#f59e0b]">
              +{m.rewardCredits} CR
            </span>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <div className="flex-1 h-1.5 bg-white/10 overflow-hidden">
            <div
              className={`h-full transition-[width] ${
                m.completed ? 'bg-[#10b981]' : 'bg-[#f59e0b]'
              }`}
              style={{ width: `${pct}%` }}
            />
          </div>
          <span className="font-mono-num text-[11px] font-semibold text-[#cbd5e1] shrink-0">
            {displayProgress} / {m.target}
          </span>
        </div>
      </div>
    );
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="missions-modal-title"
      className="fixed inset-0 z-40 flex items-center justify-center bg-[#090b10]/88 p-3 sm:p-6 overflow-y-auto"
    >
      <div className="w-full max-w-2xl bg-[#12151d] border border-white/15 p-5 sm:p-7 flex flex-col gap-4 my-auto max-h-[92dvh]">
        {/* Header */}
        <div className="flex items-start justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 bg-[#e63946]/15 border border-[#e63946]/40 flex items-center justify-center text-[#e63946] shrink-0">
              <Target className="w-5 h-5" />
            </div>
            <div>
              <span className="text-[11px] font-medium tracking-[0.16em] text-[#94a3b8] uppercase">
                Driver Career &amp; Challenges
              </span>
              <h2
                id="missions-modal-title"
                className="font-display text-3xl sm:text-4xl font-extrabold italic tracking-tight text-[#f5f2eb]"
              >
                Missions &amp; Rank
              </h2>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close missions and career"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center border border-white/15 bg-[#181c26] text-[#cbd5e1] hover:text-white cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Career Rank & Credits Banner */}
        <div className="p-3.5 bg-[#0c0e12] border border-white/12 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shrink-0">
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <Award className="w-4 h-4 shrink-0" style={{ color: rankInfo.current.color }} />
              <span className="font-display text-lg font-bold tracking-wide text-[#f5f2eb]">
                {rankInfo.current.title}
              </span>
              <span className="font-mono-num text-xs text-[#94a3b8]">
                {careerXp.toLocaleString()} XP
              </span>
            </div>
            <div className="flex items-center gap-2.5 mt-1.5">
              <div className="flex-1 h-1.5 bg-white/10 overflow-hidden">
                <div
                  className="h-full transition-[width]"
                  style={{
                    width: `${rankInfo.progressPct}%`,
                    backgroundColor: rankInfo.current.color,
                  }}
                />
              </div>
              <span className="text-[10px] font-mono-num text-[#94a3b8] shrink-0">
                {rankInfo.next
                  ? `${(rankInfo.next.minXp - careerXp).toLocaleString()} XP to ${rankInfo.next.title}`
                  : 'MAX RANK'}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 px-3 py-2 bg-[#161a24] border border-white/10 shrink-0">
            <Coins className="w-4 h-4 text-[#f59e0b]" />
            <div>
              <div className="text-[10px] uppercase tracking-wider text-[#94a3b8]">Balance</div>
              <div className="font-mono-num text-sm font-bold text-[#f5f2eb]">
                {credits.toLocaleString()} CR
              </div>
            </div>
          </div>
        </div>

        {isGuest && (
          <div className="px-3.5 py-2.5 bg-[#181c26] border border-white/10 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
            <span className="text-[#cbd5e1]">
              Guest progress saves on this device. Sign in to sync credits &amp; upgrades to your account.
            </span>
            <button
              type="button"
              onClick={onOpenAuth}
              className="min-h-[36px] px-3 bg-[#e63946] hover:bg-[#dc2626] text-xs font-semibold text-[#f5f2eb] cursor-pointer whitespace-nowrap"
            >
              Sign In / Join
            </button>
          </div>
        )}

        {/* Tabs */}
        <div className="grid grid-cols-2 gap-1 p-1 bg-[#0c0e12] border border-white/10 shrink-0">
          <button
            type="button"
            onClick={() => setTab('missions')}
            className={`min-h-[42px] text-xs font-semibold tracking-wider uppercase cursor-pointer whitespace-nowrap ${
              tab === 'missions'
                ? 'bg-[#e63946] text-[#f5f2eb]'
                : 'text-[#94a3b8] hover:text-[#f5f2eb]'
            }`}
          >
            Active Challenges ({missions.filter((m) => m.completed).length}/{missions.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('career')}
            className={`min-h-[42px] text-xs font-semibold tracking-wider uppercase cursor-pointer whitespace-nowrap ${
              tab === 'career'
                ? 'bg-[#e63946] text-[#f5f2eb]'
                : 'text-[#94a3b8] hover:text-[#f5f2eb]'
            }`}
          >
            Career Stats &amp; Tiers
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto pr-1 flex flex-col gap-4">
          {tab === 'missions' ? (
            <>
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold tracking-[0.14em] text-[#f59e0b] uppercase">
                    Daily Challenges
                  </span>
                  <span className="text-[10px] text-[#94a3b8]">Resets 00:00 UTC</span>
                </div>
                <div className="flex flex-col gap-2">
                  {dailyMissions.map(renderMissionCard)}
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold tracking-[0.14em] text-[#10b981] uppercase">
                    Weekly Challenges
                  </span>
                  <span className="text-[10px] text-[#94a3b8]">Resets Monday UTC</span>
                </div>
                <div className="flex flex-col gap-2">
                  {weeklyMissions.map(renderMissionCard)}
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                <div className="p-3.5 bg-[#0c0e12] border border-white/12">
                  <div className="flex items-center gap-1.5 text-[10px] text-[#94a3b8] uppercase tracking-wider">
                    <Route className="w-3.5 h-3.5 text-[#38bdf8]" />
                    <span>Distance</span>
                  </div>
                  <div className="font-mono-num text-xl font-bold text-[#f5f2eb] mt-1">
                    {stats.totalDistanceKm.toFixed(1)} km
                  </div>
                </div>
                <div className="p-3.5 bg-[#0c0e12] border border-white/12">
                  <div className="flex items-center gap-1.5 text-[10px] text-[#94a3b8] uppercase tracking-wider">
                    <Flame className="w-3.5 h-3.5 text-[#f59e0b]" />
                    <span>Near Misses</span>
                  </div>
                  <div className="font-mono-num text-xl font-bold text-[#f5f2eb] mt-1">
                    {stats.totalNearMisses.toLocaleString()}
                  </div>
                </div>
                <div className="p-3.5 bg-[#0c0e12] border border-white/12">
                  <div className="flex items-center gap-1.5 text-[10px] text-[#94a3b8] uppercase tracking-wider">
                    <ShieldAlert className="w-3.5 h-3.5 text-[#e63946]" />
                    <span>Takedowns</span>
                  </div>
                  <div className="font-mono-num text-xl font-bold text-[#f5f2eb] mt-1">
                    {stats.totalTakedowns.toLocaleString()}
                  </div>
                </div>
                <div className="p-3.5 bg-[#0c0e12] border border-white/12">
                  <div className="text-[10px] text-[#94a3b8] uppercase tracking-wider">
                    Bosses Wrecked
                  </div>
                  <div className="font-mono-num text-xl font-bold text-[#f5f2eb] mt-1">
                    {stats.totalBosses.toLocaleString()}
                  </div>
                </div>
                <div className="p-3.5 bg-[#0c0e12] border border-white/12">
                  <div className="text-[10px] text-[#94a3b8] uppercase tracking-wider">
                    Total Runs
                  </div>
                  <div className="font-mono-num text-xl font-bold text-[#f5f2eb] mt-1">
                    {stats.totalRuns.toLocaleString()}
                  </div>
                </div>
                <div className="p-3.5 bg-[#0c0e12] border border-white/12">
                  <div className="flex items-center gap-1.5 text-[10px] text-[#94a3b8] uppercase tracking-wider">
                    <Trophy className="w-3.5 h-3.5 text-[#f59e0b]" />
                    <span>Best Score</span>
                  </div>
                  <div className="font-mono-num text-xl font-bold text-[#f5f2eb] mt-1">
                    {stats.bestScore.toLocaleString()}
                  </div>
                </div>
              </div>

              {/* Grandmaster Prestige Tier Card */}
              <div
                className={`p-3.5 border flex flex-col gap-2.5 ${
                  isGrandmaster
                    ? 'bg-[#C084FC]/15 border-[#C084FC]/60'
                    : 'bg-[#0c0e12] border-[#C084FC]/30'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Crown className="w-4 h-4 text-[#C084FC] shrink-0" />
                    <span className="font-display text-lg font-extrabold italic tracking-wide text-[#f5f2eb]">
                      {GRANDMASTER_RANK.title}
                    </span>
                    <span className="text-[10px] font-bold uppercase tracking-wider text-[#C084FC]">
                      Above Apex Legend
                    </span>
                  </div>
                  <span
                    className={`text-[10px] font-bold uppercase tracking-wider ${
                      isGrandmaster ? 'text-[#10b981]' : 'text-[#94a3b8]'
                    }`}
                  >
                    {isGrandmaster ? 'Unlocked' : 'Locked'}
                  </span>
                </div>

                <div className="flex items-center justify-between gap-2 text-xs px-2.5 py-2 bg-[#12151d] border border-white/10">
                  <span className="text-[#cbd5e1]">Unlock all garage vehicles</span>
                  <span
                    className={`font-mono-num font-bold ${
                      allCarsUnlocked ? 'text-[#10b981]' : 'text-[#f59e0b]'
                    }`}
                  >
                    {unlockedCount} / {totalCars}
                  </span>
                </div>

                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-[#94a3b8]">
                    <span>Reach any 1 solo score target</span>
                    <span className={anyScoreTargetMet ? 'text-[#10b981] font-bold' : ''}>
                      {anyScoreTargetMet ? 'Met' : 'Pending'}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                    {(
                      [
                        { id: 'classic', label: 'Classic', target: GRANDMASTER_MODE_TARGETS.classic },
                        { id: 'blitz', label: 'Turbo Blitz', target: GRANDMASTER_MODE_TARGETS.blitz },
                        { id: 'endless', label: 'Endless', target: GRANDMASTER_MODE_TARGETS.endless },
                        { id: 'hardcore', label: 'Hardcore', target: GRANDMASTER_MODE_TARGETS.hardcore },
                      ] as const
                    ).map((item) => {
                      const best = modeBestScores[item.id] ?? 0;
                      const hit = best >= item.target;
                      return (
                        <div
                          key={item.id}
                          className={`px-2.5 py-1.5 border flex items-center justify-between gap-1 ${
                            hit
                              ? 'bg-[#10b981]/12 border-[#10b981]/40 text-[#6ee7b7]'
                              : 'bg-[#12151d] border-white/10 text-[#94a3b8]'
                          }`}
                        >
                          <span className="truncate">{item.label}</span>
                          <span className="font-mono-num font-semibold shrink-0">
                            {best.toLocaleString()} / {item.target / 1_000_000}M
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <span className="text-[11px] font-medium tracking-[0.14em] text-[#94a3b8] uppercase">
                  Career Rank Ladder
                </span>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {CAREER_RANKS.map((tier) => {
                    const reached = careerXp >= tier.minXp;
                    const isCurrent = rankInfo.current.id === tier.id;
                    return (
                      <div
                        key={tier.id}
                        className={`px-3 py-2.5 border flex items-center justify-between gap-2 ${
                          isCurrent
                            ? 'bg-[#171c26] border-[#f59e0b]'
                            : reached
                              ? 'bg-[#0c0e12] border-white/20'
                              : 'bg-[#0c0e12]/60 border-white/8 opacity-60'
                        }`}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className="w-2.5 h-2.5 shrink-0"
                            style={{ backgroundColor: tier.color }}
                          />
                          <span className="text-xs font-semibold text-[#f5f2eb] truncate">
                            {tier.title}
                          </span>
                        </div>
                        <span className="font-mono-num text-[11px] text-[#94a3b8] shrink-0">
                          {tier.minXp.toLocaleString()} XP
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
