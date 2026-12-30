import React from 'react';
import {
  X,
  HelpCircle,
  Gamepad2,
  Smartphone,
  Flame,
  ShieldAlert,
  Trophy,
  CloudRain,
  Zap,
} from 'lucide-react';
import { SOLO_GAME_MODES } from '../game/types';

interface HowToPlayModalProps {
  onClose: () => void;
}

export const HowToPlayModal: React.FC<HowToPlayModalProps> = ({ onClose }) => {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="howtoplay-modal-title"
      className="fixed inset-0 z-40 flex items-center justify-center bg-[#090b10]/88 p-4 sm:p-6 overflow-y-auto"
    >
      <div className="w-full max-w-2xl bg-[#12151d] border border-white/15 p-5 sm:p-7 flex flex-col gap-5 my-auto max-h-[92dvh]">
        <div className="flex items-start justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 bg-[#f59e0b]/15 border border-[#f59e0b]/40 flex items-center justify-center text-[#f59e0b] shrink-0">
              <HelpCircle className="w-5 h-5" />
            </div>
            <div>
              <span className="text-[11px] font-medium tracking-[0.16em] text-[#94a3b8] uppercase">
                Driver Briefing
              </span>
              <h2
                id="howtoplay-modal-title"
                className="font-display text-3xl sm:text-4xl font-extrabold italic tracking-tight text-[#f5f2eb]"
              >
                How to Play
              </h2>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close how to play"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center border border-white/15 bg-[#181c26] text-[#cbd5e1] hover:text-white cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto pr-1 flex flex-col gap-4 text-xs sm:text-sm text-[#cbd5e1]">
          {/* Panoramic Biome Showcase Banner */}
          <div className="relative overflow-hidden border border-white/15 bg-[#090b10]">
            <img
              src="/assets/images/biomes_showcase.jpg"
              alt="Redline Runner Biomes: Canyon, Pine Forest, Coastal Highway, and Industrial Port"
              className="w-full h-28 sm:h-36 object-cover"
              loading="lazy"
            />
            <div className="absolute inset-0 bg-gradient-to-t from-[#12151d] via-[#12151d]/30 to-transparent flex items-end justify-between p-3">
              <span className="text-[11px] sm:text-xs font-semibold tracking-wider uppercase text-[#f5f2eb] drop-shadow">
                4 Biomes: Canyon · Pine · Coast · Industrial
              </span>
              <span className="text-[10px] text-[#cbd5e1] tracking-widest uppercase bg-black/60 px-2 py-0.5 border border-white/15">
                Dynamic Weather
              </span>
            </div>
          </div>

          {/* Controls */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="p-3.5 bg-[#0c0e12] border border-white/12 flex flex-col gap-2">
              <div className="flex items-center gap-2 text-[#f5f2eb] font-semibold text-xs uppercase tracking-wider">
                <Gamepad2 className="w-4 h-4 text-[#f59e0b]" />
                <span>Desktop Controls</span>
              </div>
              <ul className="space-y-1 text-xs text-[#94a3b8]">
                <li><strong className="text-[#f5f2eb]">A / D</strong> or <strong className="text-[#f5f2eb]">Left / Right</strong> — Steer lanes</li>
                <li><strong className="text-[#f5f2eb]">W / S</strong> or <strong className="text-[#f5f2eb]">Up / Down</strong> — Gas / Brake</li>
                <li><strong className="text-[#f5f2eb]">Space</strong> or <strong className="text-[#f5f2eb]">Shift</strong> — Fire Nitro boost</li>
                <li><strong className="text-[#f5f2eb]">Esc / P</strong> — Pause · <strong className="text-[#f5f2eb]">M</strong> — Mute audio</li>
              </ul>
            </div>

            <div className="p-3.5 bg-[#0c0e12] border border-white/12 flex flex-col gap-2">
              <div className="flex items-center gap-2 text-[#f5f2eb] font-semibold text-xs uppercase tracking-wider">
                <Smartphone className="w-4 h-4 text-[#10b981]" />
                <span>Mobile Controls</span>
              </div>
              <ul className="space-y-1 text-xs text-[#94a3b8]">
                <li>Touch pads default for crisp thumb steering; toggle <strong className="text-[#f5f2eb]">Tilt</strong> anytime for gyroscope steering.</li>
                <li><strong className="text-[#f5f2eb]">Auto-Gas</strong> ramps speed smoothly; toggle <strong className="text-[#f5f2eb]">Haptics</strong> for impact feedback.</li>
                <li>Tap <strong className="text-[#f5f2eb]">Brake</strong> before tight gaps or <strong className="text-[#f5f2eb]">Nitro</strong> to blast past traffic.</li>
              </ul>
            </div>
          </div>

          {/* Core Scoring & Combat */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="p-3.5 bg-[#0c0e12] border border-white/12 flex flex-col gap-1.5">
              <div className="flex items-center gap-2 text-[#f5f2eb] font-semibold text-xs uppercase tracking-wider">
                <Flame className="w-4 h-4 text-[#e63946]" />
                <span>Near-Misses &amp; Takedowns</span>
              </div>
              <p className="text-xs text-[#94a3b8] leading-relaxed">
                Pass closely beside traffic at speed to build your score combo (up to x8) and recharge Nitro. Side-ram or Nitro-boost into <strong className="text-[#f5f2eb]">Rival Interceptors</strong> to spin them out for bonus points.
              </p>
            </div>

            <div className="p-3.5 bg-[#0c0e12] border border-white/12 flex flex-col gap-2">
              <div className="relative overflow-hidden border border-white/10">
                <img
                  src="/assets/images/rival_pursuit_card.jpg"
                  alt="Chief Interceptor Boss Pursuit"
                  className="w-full h-24 object-cover"
                  loading="lazy"
                />
              </div>
              <div className="flex items-center gap-2 text-[#f5f2eb] font-semibold text-xs uppercase tracking-wider">
                <ShieldAlert className="w-4 h-4 text-[#f59e0b]" />
                <span>Boss Pursuits &amp; Road Events</span>
              </div>
              <p className="text-xs text-[#94a3b8] leading-relaxed">
                From Sector 2 onward, dodge <strong className="text-[#f5f2eb]">Roadblocks</strong> and head-on <strong className="text-[#f5f2eb]">Oncoming Sirens</strong>. Every 2nd sector spawns a multi-hit <strong className="text-[#f5f2eb]">Chief Interceptor</strong> boss—ram it with Nitro for a massive bounty.
              </p>
            </div>
          </div>

          {/* Weather, Upgrades & Ghosts */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="p-3.5 bg-[#0c0e12] border border-white/12 flex flex-col gap-1.5">
              <div className="flex items-center gap-2 text-[#f5f2eb] font-semibold text-xs uppercase tracking-wider">
                <CloudRain className="w-4 h-4 text-[#38bdf8]" />
                <span>Dynamic Weather &amp; Night</span>
              </div>
              <p className="text-xs text-[#94a3b8] leading-relaxed">
                Time of day shifts through Day, Dusk, and Night (switching on headlights) while Rain slicks the road and Dust brings crosswinds as sectors advance.
              </p>
            </div>

            <div className="p-3.5 bg-[#0c0e12] border border-white/12 flex flex-col gap-1.5">
              <div className="flex items-center gap-2 text-[#f5f2eb] font-semibold text-xs uppercase tracking-wider">
                <Zap className="w-4 h-4 text-[#10b981]" />
                <span>Upgrades, Missions &amp; Ghosts</span>
              </div>
              <p className="text-xs text-[#94a3b8] leading-relaxed">
                Earn <strong className="text-[#f5f2eb]">Credits (CR)</strong> from races and Daily/Weekly Missions to tune Engine, Nitro, Grip Tires, and Armor in the Garage. Toggle <strong className="text-[#f5f2eb]">Ghost Rival</strong> on the start deck to race the #1 run.
              </p>
            </div>
          </div>

          {/* Game Modes */}
          <div className="p-3.5 bg-[#0c0e12] border border-white/12 flex flex-col gap-2.5">
            <div className="flex items-center gap-2 text-[#f5f2eb] font-semibold text-xs uppercase tracking-wider">
              <Trophy className="w-4 h-4 text-[#f59e0b]" />
              <span>Game Modes</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {SOLO_GAME_MODES.map((m) => (
                <div key={m.id} className="p-2.5 bg-[#151923] border border-white/10">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-xs text-[#f5f2eb]">{m.label}</span>
                    <span className="text-[10px] font-mono-num uppercase text-[#f59e0b]">{m.shortNote}</span>
                  </div>
                  <p className="text-[11px] text-[#94a3b8] mt-1 leading-relaxed">{m.description}</p>
                </div>
              ))}
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={onClose}
          className="h-11 px-6 bg-[#e63946] hover:bg-[#dc2626] text-[#f5f2eb] font-display text-lg font-bold tracking-wider uppercase cursor-pointer shrink-0"
        >
          Got It
        </button>
      </div>
    </div>
  );
};
