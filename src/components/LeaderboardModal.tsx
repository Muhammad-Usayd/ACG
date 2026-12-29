import React, { useEffect, useState } from 'react';
import { X, Trophy } from 'lucide-react';
import { API_URL, apiFetch, readJsonResponse } from '../api';
import {
  AuthUser,
  CAR_CLASSES,
  LeaderboardEntry,
  SOLO_GAME_MODES,
  getCarSpec,
  getCareerRankInfo,
} from '../game/types';
import { DriverAvatar } from './DriverAvatar';
import { DriverIdentity } from './DriverIdentity';

interface LeaderboardModalProps {
  authToken: string | null;
  authUser: AuthUser | null;
  initialModeFilter?: string;
  refreshKey?: number;
  onClose: () => void;
  onOpenAuth: () => void;
}

const MODE_FILTER_TABS = [
  { id: 'all', label: 'All Modes' },
  ...SOLO_GAME_MODES.map((m) => ({ id: m.id, label: m.label })),
  { id: 'multiplayer', label: 'Multiplayer' },
];

const CATEGORY_FILTER_TABS = [
  { id: 'all', label: 'All Cars' },
  ...CAR_CLASSES.map((c) => ({ id: `class:${c.id}`, label: c.label })),
];

const MODE_LABEL_MAP = new Map<string, string>(
  SOLO_GAME_MODES.map((m) => [m.id, m.label])
);

function formatEntryMode(entry: LeaderboardEntry): string {
  if (entry.mode === 'multiplayer') return 'Multiplayer';
  return MODE_LABEL_MAP.get(entry.gameMode) ?? 'Classic';
}

export const LeaderboardModal: React.FC<LeaderboardModalProps> = ({
  authToken,
  authUser,
  initialModeFilter = 'all',
  refreshKey = 0,
  onClose,
  onOpenAuth,
}) => {
  const [modeFilter, setModeFilter] = useState<string>(initialModeFilter);
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [entries, setEntries] = useState<LeaderboardEntry[]>([]);
  const [myEntry, setMyEntry] = useState<LeaderboardEntry | null>(null);
  const [totalPlayers, setTotalPlayers] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      setError(null);
      try {
        const headers: Record<string, string> = {};
        if (authToken) {
          headers.Authorization = `Bearer ${authToken}`;
        }
        const url = `${API_URL}/api/leaderboard?car=${encodeURIComponent(
          categoryFilter
        )}&mode=${encodeURIComponent(modeFilter)}`;
        const res = await apiFetch(url, { headers });
        const data = await readJsonResponse<{
          entries: LeaderboardEntry[];
          myEntry: LeaderboardEntry | null;
          totalPlayers: number;
          error: string;
        }>(res);
        if (!res.ok || !Array.isArray(data.entries)) {
          throw new Error(data.error || 'Failed to load leaderboard');
        }
        if (!cancelled) {
          setEntries(data.entries);
          setMyEntry(data.myEntry ?? null);
          setTotalPlayers(Number(data.totalPlayers ?? data.entries.length));
        }
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error && err.message
              ? err.message
              : 'Unable to reach leaderboard right now.'
          );
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [categoryFilter, modeFilter, authToken, refreshKey]);

  const activeCategory =
    CATEGORY_FILTER_TABS.find((tab) => tab.id === categoryFilter) ?? CATEGORY_FILTER_TABS[0];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="leaderboard-title"
      className="fixed inset-0 z-30 flex items-center justify-center bg-[#090b10]/85 p-3 sm:p-6 overflow-y-auto"
    >
      <div className="w-full max-w-3xl bg-[#12151d] border border-white/15 p-4 sm:p-7 flex flex-col gap-3.5 my-auto max-h-[92dvh]">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 bg-[#f59e0b]/15 border border-[#f59e0b]/40 flex items-center justify-center text-[#f59e0b] shrink-0">
              <Trophy className="w-5 h-5" />
            </div>
            <div>
              <span className="text-[11px] font-medium tracking-[0.16em] text-[#94a3b8] uppercase">
                {activeCategory.label} · {totalPlayers} Ranked {totalPlayers === 1 ? 'Driver' : 'Drivers'}
              </span>
              <h2
                id="leaderboard-title"
                className="font-display text-3xl sm:text-4xl font-extrabold italic tracking-tight text-[#f5f2eb]"
              >
                Leaderboard
              </h2>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close leaderboard"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center border border-white/15 bg-[#181c26] text-[#cbd5e1] hover:text-white cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex items-center gap-1 p-1 bg-[#0c0e12] border border-white/10 overflow-x-auto">
          {MODE_FILTER_TABS.map((tab) => {
            const active = modeFilter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setModeFilter(tab.id)}
                className={`min-h-[38px] px-3 text-xs font-semibold tracking-wide transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-[#f59e0b] text-[#0c0e12]'
                    : 'text-[#94a3b8] hover:text-[#f5f2eb]'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="grid grid-cols-3 sm:grid-cols-6 gap-1 p-1 bg-[#0c0e12] border border-white/10">
          {CATEGORY_FILTER_TABS.map((tab) => {
            const active = categoryFilter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setCategoryFilter(tab.id)}
                className={`min-h-[38px] px-2 text-xs font-semibold tracking-wide transition-colors cursor-pointer whitespace-nowrap ${
                  active
                    ? 'bg-[#e63946] text-[#f5f2eb]'
                    : 'text-[#94a3b8] hover:text-[#f5f2eb] bg-[#12151d]/60'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {authUser ? (
          <div className="px-4 py-3 bg-[#181c26] border border-white/10 flex flex-wrap items-center justify-between gap-3 text-sm">
            <div className="flex items-center gap-2">
              <DriverAvatar avatar={authUser.avatar} username={authUser.username} sizeClass="w-6 h-6" />
              <span className="text-xs text-[#94a3b8] uppercase tracking-wider">Your Best</span>
              <span className="font-mono-num font-bold text-[#f59e0b]">
                {myEntry ? `#${myEntry.rank}` : 'Unranked'}
              </span>
              <span className="text-[#94a3b8]">·</span>
              <DriverIdentity
                username={authUser.username}
                isFounder={authUser.isFounder}
                compact
                nameClassName="font-semibold text-[#f5f2eb]"
              />
            </div>
            {myEntry ? (
              <div className="flex flex-wrap items-center gap-3 text-xs text-[#cbd5e1]">
                <span>
                  <strong className="font-mono-num text-[#f5f2eb]">{myEntry.score.toLocaleString()}</strong>
                </span>
                <span className="text-[#94a3b8]">·</span>
                <span>{getCarSpec(myEntry.carSpec).name}</span>
                <span className="text-[#94a3b8]">·</span>
                <span className="text-[#f59e0b] font-medium">{formatEntryMode(myEntry)}</span>
              </div>
            ) : (
              <span className="text-xs text-[#94a3b8]">
                Complete a run in {activeCategory.label} to claim a rank.
              </span>
            )}
          </div>
        ) : (
          <div className="px-4 py-3 bg-[#181c26] border border-white/10 flex flex-wrap items-center justify-between gap-3">
            <span className="text-xs text-[#cbd5e1]">
              Sign in or create an account to submit your high scores to the global leaderboard.
            </span>
            <button
              type="button"
              onClick={onOpenAuth}
              className="min-h-[40px] px-4 bg-[#e63946] hover:bg-[#dc2626] text-xs font-semibold text-[#f5f2eb] cursor-pointer whitespace-nowrap"
            >
              Sign In / Join
            </button>
          </div>
        )}

        <div className="overflow-y-auto flex-1 min-h-[240px]">
          {loading ? (
            <div
              aria-busy="true"
              aria-label={`Loading ${activeCategory.label} standings`}
              className="border border-white/10 bg-[#0c0e12] divide-y divide-white/5"
            >
              {Array.from({ length: 6 }).map((_, idx) => (
                <div
                  key={idx}
                  className="px-3 py-3 flex items-center justify-between gap-3 animate-pulse"
                >
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <div className="h-4 w-8 bg-white/10 shrink-0" />
                    <div className="h-6 w-6 bg-white/10 shrink-0" />
                    <div className="flex flex-col gap-1.5 flex-1 max-w-[160px]">
                      <div className="h-3.5 w-28 bg-white/12" />
                      <div className="h-2.5 w-20 bg-white/8" />
                    </div>
                  </div>
                  <div className="h-3.5 w-24 bg-white/10 hidden sm:block" />
                  <div className="h-4 w-16 bg-white/12 shrink-0" />
                </div>
              ))}
            </div>
          ) : error ? (
            <div className="border border-white/10 bg-[#0c0e12] p-10 text-center text-sm text-[#ef4444]">
              {error}
            </div>
          ) : entries.length === 0 ? (
            <div className="border border-white/10 bg-[#0c0e12] p-10 text-center text-sm text-[#94a3b8]">
              No ranked runs recorded yet for {activeCategory.label}
              {modeFilter !== 'all' ? ' in this mode' : ''}. Be the first to set the pace!
            </div>
          ) : (
            <div className="border border-white/10 bg-[#0c0e12] overflow-x-auto">
              <table className="w-full text-left border-collapse text-sm">
                <thead>
                  <tr className="border-b border-white/10 text-[11px] font-medium tracking-[0.14em] text-[#94a3b8] uppercase bg-[#141821]">
                    <th className="py-3 px-3 w-14">Rank</th>
                    <th className="py-3 px-3">Driver</th>
                    <th className="py-3 px-3">Vehicle</th>
                    <th className="py-3 px-3">Mode</th>
                    <th className="py-3 px-3 text-right">Score</th>
                    <th className="py-3 px-3 text-right hidden sm:table-cell">Distance</th>
                    <th className="py-3 px-3 text-right hidden sm:table-cell">Sector</th>
                    <th className="py-3 px-3 text-right hidden md:table-cell">Peak</th>
                  </tr>
                </thead>
                <tbody>
                  {entries.map((row) => {
                    const isMe = authUser?.id === row.userId;
                    const rankBadge = getCareerRankInfo(row.careerXp ?? 0, Boolean(row.isGrandmaster)).current;
                    const spec = getCarSpec(row.carSpec);
                    const modeLabel = formatEntryMode(row);
                    return (
                      <tr
                        key={`${row.userId}-${row.rank}`}
                        className={`border-b border-white/5 ${
                          isMe ? 'bg-[#e63946]/12' : 'hover:bg-white/[0.03]'
                        }`}
                      >
                        <td className="py-2.5 px-3 font-mono-num font-bold w-14">
                          <span
                            className={
                              row.rank === 1
                                ? 'text-[#f59e0b]'
                                : row.rank === 2
                                  ? 'text-[#e2e8f0]'
                                  : row.rank === 3
                                    ? 'text-[#d97706]'
                                    : 'text-[#94a3b8]'
                            }
                          >
                            #{row.rank}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 font-semibold text-[#f5f2eb]">
                          <div className="flex items-center gap-2">
                            <DriverAvatar avatar={row.avatar} username={row.username} sizeClass="w-6 h-6" />
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <DriverIdentity username={row.username} isFounder={row.isFounder} compact />
                                {isMe && (
                                  <span className="text-[10px] font-bold tracking-wider text-[#f59e0b] uppercase shrink-0">
                                    You
                                  </span>
                                )}
                              </div>
                              <div
                                className="text-[10px] font-medium tracking-wider uppercase"
                                style={{ color: rankBadge.color }}
                              >
                                {rankBadge.title}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="py-2.5 px-3 text-xs font-medium text-[#cbd5e1] whitespace-nowrap">
                          <div className="flex items-center gap-2">
                            <span
                              className="w-2 h-2 shrink-0 border border-white/25"
                              style={{ backgroundColor: spec.primaryColor }}
                            />
                            <span>{spec.name}</span>
                          </div>
                        </td>
                        <td className="py-2.5 px-3 text-xs font-medium text-[#f59e0b] whitespace-nowrap">
                          {modeLabel}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono-num font-bold text-[#f5f2eb] whitespace-nowrap">
                          {row.score.toLocaleString()}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono-num text-[#cbd5e1] hidden sm:table-cell whitespace-nowrap">
                          {row.distanceKm.toFixed(2)} km
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono-num text-[#cbd5e1] hidden sm:table-cell">
                          {row.sector}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono-num text-[#94a3b8] hidden md:table-cell whitespace-nowrap">
                          {row.peakSpeedKmh} km/h
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
