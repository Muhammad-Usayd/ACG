import React, { useState } from 'react';
import { X, RotateCcw, Check, Coins, Zap, Lock, Unlock } from 'lucide-react';
import {
  CAR_CLASSES,
  CAR_SPECS,
  CarClassId,
  CarCustomization,
  CarSpecId,
  CarUpgrades,
  DEFAULT_CAR_UPGRADES,
  MAX_UPGRADE_STAGE,
  MIN_SPEED_LIMIT_KMH,
  PAINT_SWATCHES,
  SPOILER_OPTIONS,
  STRIPE_COLORS,
  STRIPE_OPTIONS,
  UPGRADE_DEFS,
  UpgradeKey,
  WHEEL_OPTIONS,
  computeUpgradedSpec,
  getCarSpec,
  getCarUnlockCost,
  getEffectiveMaxSpeedKmh,
  getNextUpgradeCost,
} from '../game/types';
import { CarSpotlightSvg, MiniCarPreview } from './TitleLogo';

interface GarageDrawerProps {
  selectedCar: CarSpecId;
  unlockedCars: string[];
  customizations: Record<string, CarCustomization>;
  upgrades: Record<string, CarUpgrades>;
  credits: number;
  upgradingKey: UpgradeKey | null;
  upgradeError: string | null;
  unlockingCarId: CarSpecId | null;
  unlockError: string | null;
  onSelectCar: (id: CarSpecId) => void;
  onUnlockCar: (id: CarSpecId) => void;
  onUpdateCustomization: (carId: CarSpecId, custom: CarCustomization) => void;
  onResetCustomization: (carId: CarSpecId) => void;
  onPurchaseUpgrade: (carId: CarSpecId, key: UpgradeKey) => void;
  onClose: () => void;
}

export const GarageDrawer: React.FC<GarageDrawerProps> = ({
  selectedCar,
  unlockedCars,
  customizations,
  upgrades,
  credits,
  upgradingKey,
  upgradeError,
  unlockingCarId,
  unlockError,
  onSelectCar,
  onUnlockCar,
  onUpdateCustomization,
  onResetCustomization,
  onPurchaseUpgrade,
  onClose,
}) => {
  const unlockedSet = new Set(unlockedCars);
  const [previewCarId, setPreviewCarId] = useState<CarSpecId>(selectedCar);
  const activeSpec = getCarSpec(previewCarId);
  const isActiveUnlocked = unlockedSet.has(activeSpec.id);
  const activeUnlockCost = getCarUnlockCost(activeSpec.id);
  const [activeClass, setActiveClass] = useState<CarClassId>(activeSpec.carClass);
  const activeCustom = customizations[activeSpec.id] ?? activeSpec.defaultCustomization;
  const activeUpgrades = upgrades[activeSpec.id] ?? DEFAULT_CAR_UPGRADES;
  const effectiveSpec = computeUpgradedSpec(activeSpec, activeUpgrades);
  const tunedMaxSpeedKmh = getEffectiveMaxSpeedKmh(effectiveSpec.maxSpeedKmh, activeCustom);
  const isSpeedLimited = tunedMaxSpeedKmh < effectiveSpec.maxSpeedKmh;

  const carsInClass = CAR_SPECS.filter((c) => c.carClass === activeClass);
  const classInfo = CAR_CLASSES.find((c) => c.id === activeClass);
  const unlockedTotalCount = CAR_SPECS.filter((c) => unlockedSet.has(c.id)).length;

  const patchCustom = (partial: Partial<CarCustomization>) => {
    if (!isActiveUnlocked) return;
    onUpdateCustomization(activeSpec.id, { ...activeCustom, ...partial });
  };

  const handleSpeedLimitChange = (nextVal: number) => {
    if (!isActiveUnlocked) return;
    const clamped = Math.max(
      Math.min(MIN_SPEED_LIMIT_KMH, effectiveSpec.maxSpeedKmh),
      Math.min(effectiveSpec.maxSpeedKmh, Math.round(nextVal))
    );
    if (clamped >= effectiveSpec.maxSpeedKmh) {
      const next = { ...activeCustom };
      delete next.speedLimitKmh;
      onUpdateCustomization(activeSpec.id, next);
    } else {
      onUpdateCustomization(activeSpec.id, { ...activeCustom, speedLimitKmh: clamped });
    }
  };

  const handleCarCardClick = (carId: CarSpecId) => {
    setPreviewCarId(carId);
    if (unlockedSet.has(carId)) {
      onSelectCar(carId);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="garage-title"
      className="fixed inset-0 z-40 flex justify-end bg-[#090b10]/82"
    >
      {/* Backdrop click closes */}
      <button
        type="button"
        aria-label="Close garage"
        onClick={onClose}
        className="hidden sm:block flex-1 cursor-default"
      />

      {/* Slide-Over Garage Drawer */}
      <aside className="w-full sm:max-w-2xl h-[100dvh] bg-[#10131a] border-l border-white/15 flex flex-col overflow-hidden">
        {/* Drawer Header */}
        <div className="flex items-center justify-between gap-4 px-4 sm:px-6 py-4 border-b border-white/10 pt-safe shrink-0">
          <div>
            <span className="text-[11px] font-medium tracking-[0.16em] text-[#94a3b8] uppercase">
              Garage · {unlockedTotalCount}/{CAR_SPECS.length} Unlocked
            </span>
            <h2
              id="garage-title"
              className="font-display text-2xl sm:text-3xl font-extrabold italic tracking-tight text-[#f5f2eb]"
            >
              Showroom &amp; Tuning
            </h2>
          </div>
          <div className="flex items-center gap-2.5 shrink-0">
            <div className="min-h-[44px] px-3 bg-[#171c26] border border-white/15 flex items-center gap-1.5">
              <Coins className="w-4 h-4 text-[#f59e0b]" />
              <span className="font-mono-num text-sm font-bold text-[#f5f2eb]">
                {credits.toLocaleString()} <span className="text-[10px] text-[#94a3b8]">CR</span>
              </span>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close garage drawer"
              className="min-h-[44px] min-w-[44px] flex items-center justify-center border border-white/15 bg-[#171c26] text-[#cbd5e1] hover:text-white cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-4 flex flex-col gap-5">
          {/* Live Spotlight Preview */}
          <div className="p-4 sm:p-5 bg-[#0b0d12] border border-white/12 flex flex-col sm:flex-row items-center gap-5">
            <div className="w-full sm:w-56 flex items-center justify-center py-1 shrink-0">
              <CarSpotlightSvg spec={activeSpec} customization={activeCustom} className="w-full max-w-[220px] h-auto" />
            </div>
            <div className="flex-1 w-full flex flex-col gap-2.5">
              <div className="flex items-baseline justify-between gap-2">
                <div>
                  <span className="text-[10px] font-semibold tracking-[0.16em] text-[#f59e0b] uppercase">
                    {CAR_CLASSES.find((c) => c.id === activeSpec.carClass)?.label}
                  </span>
                  <h3 className="font-display text-2xl sm:text-3xl font-extrabold italic text-[#f5f2eb] leading-none mt-0.5">
                    {activeSpec.name}
                  </h3>
                </div>
                <span className="font-mono-num text-sm font-bold text-[#cbd5e1] shrink-0">
                  {tunedMaxSpeedKmh} km/h
                </span>
              </div>
              <p className="text-xs text-[#94a3b8]">{activeSpec.tagline}</p>

              <div className="grid grid-cols-3 gap-3 pt-1 text-[10px] text-[#94a3b8]">
                <div className="flex flex-col gap-1">
                  <span className="uppercase tracking-wider">Speed</span>
                  <div className="flex gap-0.5">
                    {[1, 2, 3, 4, 5].map((n) => (
                      <span
                        key={n}
                        className={`flex-1 h-1.5 ${n <= effectiveSpec.speedRating ? 'bg-[#f5f2eb]' : 'bg-white/15'}`}
                      />
                    ))}
                  </div>
                </div>
                <div className="flex flex-col gap-1">
                  <span className="uppercase tracking-wider">Handling</span>
                  <div className="flex gap-0.5">
                    {[1, 2, 3, 4, 5].map((n) => (
                      <span
                        key={n}
                        className={`flex-1 h-1.5 ${n <= effectiveSpec.handlingRating ? 'bg-[#f59e0b]' : 'bg-white/15'}`}
                      />
                    ))}
                  </div>
                </div>
                <div className="flex flex-col gap-1">
                  <span className="uppercase tracking-wider">Armor ({effectiveSpec.maxArmor})</span>
                  <div className="flex gap-0.5">
                    {[1, 2, 3, 4, 5].map((n) => (
                      <span
                        key={n}
                        className={`flex-1 h-1.5 ${n <= effectiveSpec.armorRating ? 'bg-[#e63946]' : 'bg-white/15'}`}
                      />
                    ))}
                  </div>
                </div>
              </div>

              {!isActiveUnlocked && (
                <div className="pt-2 flex flex-col gap-2">
                  {unlockError && (
                    <div role="alert" className="text-xs text-[#fca5a5] bg-[#ef4444]/15 border border-[#ef4444]/40 px-3 py-1.5">
                      {unlockError}
                    </div>
                  )}
                  <button
                    type="button"
                    disabled={credits < activeUnlockCost || unlockingCarId !== null}
                    onClick={() => onUnlockCar(activeSpec.id)}
                    className={`min-h-[42px] px-4 text-xs font-bold uppercase tracking-wider border flex items-center justify-center gap-2 transition-colors whitespace-nowrap ${
                      credits >= activeUnlockCost && unlockingCarId === null
                        ? 'bg-[#f59e0b] hover:bg-[#d97706] border-[#f59e0b] text-[#0c0e12] cursor-pointer'
                        : 'bg-[#171c26] border-white/15 text-[#94a3b8] cursor-not-allowed'
                    }`}
                  >
                    {unlockingCarId === activeSpec.id ? (
                      <>
                        <Unlock className="w-4 h-4" />
                        <span>Unlocking...</span>
                      </>
                    ) : (
                      <>
                        <Lock className="w-3.5 h-3.5" />
                        <span>
                          {credits >= activeUnlockCost
                            ? `Unlock ${activeSpec.name} · ${activeUnlockCost.toLocaleString()} CR`
                            : `Need ${activeUnlockCost.toLocaleString()} CR to Unlock`}
                        </span>
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* 5 Class Tabs */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium tracking-[0.16em] text-[#94a3b8] uppercase">
                Vehicle Classes
              </span>
              {classInfo && (
                <span className="text-[11px] text-[#94a3b8]">{classInfo.subtitle}</span>
              )}
            </div>
            <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
              {CAR_CLASSES.map((cls) => {
                const active = cls.id === activeClass;
                return (
                  <button
                    key={cls.id}
                    type="button"
                    onClick={() => setActiveClass(cls.id)}
                    className={`min-h-[42px] px-3.5 text-xs font-semibold tracking-wide border transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      active
                        ? 'bg-[#e63946] border-[#e63946] text-[#f5f2eb]'
                        : 'bg-[#161a24] border-white/10 text-[#94a3b8] hover:text-[#f5f2eb]'
                    }`}
                  >
                    {cls.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Vehicles Grid inside Active Class */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {carsInClass.map((spec) => {
              const isSelected = spec.id === selectedCar;
              const isPreview = spec.id === previewCarId;
              const unlocked = unlockedSet.has(spec.id);
              const unlockCost = getCarUnlockCost(spec.id);
              const custom = customizations[spec.id] ?? spec.defaultCustomization;
              const carUps = upgrades[spec.id] ?? DEFAULT_CAR_UPGRADES;
              const eff = computeUpgradedSpec(spec, carUps);
              const totalStages = carUps.engine + carUps.nitro + carUps.tires + carUps.armor;
              return (
                <button
                  key={spec.id}
                  type="button"
                  onClick={() => handleCarCardClick(spec.id)}
                  className={`p-3 border text-left transition-colors cursor-pointer flex items-center justify-between gap-3 min-h-[68px] ${
                    isSelected
                      ? 'bg-[#171c26] border-[#e63946]'
                      : isPreview
                        ? 'bg-[#171c26] border-[#f59e0b]'
                        : unlocked
                          ? 'bg-[#0c0e12] border-white/10 hover:border-white/25'
                          : 'bg-[#0c0e12]/70 border-white/8 hover:border-white/25 opacity-85'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className={unlocked ? '' : 'grayscale opacity-70'}>
                      <MiniCarPreview spec={spec} customization={custom} />
                    </div>
                    <div className="min-w-0">
                      <div className="font-display text-lg font-bold text-[#f5f2eb] leading-tight truncate flex items-center gap-1.5">
                        <span className="truncate">{spec.name}</span>
                        {!unlocked && <Lock className="w-3.5 h-3.5 text-[#f59e0b] shrink-0" />}
                      </div>
                      <div className="text-[11px] text-[#94a3b8] truncate">
                        {getEffectiveMaxSpeedKmh(eff.maxSpeedKmh, custom)} km/h · Armor {eff.maxArmor}
                        {totalStages > 0 ? ` · +${totalStages} Stg` : ''}
                      </div>
                    </div>
                  </div>
                  {isSelected ? (
                    <span className="text-[10px] font-bold tracking-wider text-[#e63946] uppercase shrink-0">
                      Active
                    </span>
                  ) : !unlocked ? (
                    <span className="font-mono-num text-[11px] font-bold text-[#f59e0b] shrink-0">
                      {unlockCost.toLocaleString()} CR
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>

          {/* Performance Tuning (Upgrades) */}
          <div className={`border-t border-white/10 pt-4 flex flex-col gap-3 ${!isActiveUnlocked ? 'opacity-55 pointer-events-none select-none' : ''}`}>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Zap className="w-4 h-4 text-[#f59e0b]" />
                <span className="text-[11px] font-medium tracking-[0.16em] text-[#f5f2eb] uppercase">
                  Performance Tuning · {activeSpec.name}
                </span>
              </div>
              <span className="text-[11px] text-[#94a3b8]">
                {isActiveUnlocked ? 'Earn CR from races & missions' : 'Unlock vehicle to tune'}
              </span>
            </div>

            {upgradeError && (
              <div role="alert" className="text-xs text-[#fca5a5] bg-[#ef4444]/15 border border-[#ef4444]/40 px-3 py-2">
                {upgradeError}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {UPGRADE_DEFS.map((def) => {
                const stage = activeUpgrades[def.key] ?? 0;
                const nextCost = getNextUpgradeCost(stage);
                const canAfford = isActiveUnlocked && nextCost !== null && credits >= nextCost;
                const busy = upgradingKey === def.key;
                return (
                  <div
                    key={def.key}
                    className="p-3 bg-[#0c0e12] border border-white/12 flex flex-col justify-between gap-2.5"
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold text-[#f5f2eb]">{def.label}</span>
                        <span className="font-mono-num text-[11px] font-semibold text-[#f59e0b] shrink-0">
                          Stg {stage}/{MAX_UPGRADE_STAGE}
                        </span>
                      </div>
                      <p className="text-[11px] text-[#94a3b8] mt-1 leading-snug">{def.description}</p>
                      <div className="flex gap-1 mt-2">
                        {[1, 2, 3].map((pip) => (
                          <span
                            key={pip}
                            className={`flex-1 h-1.5 ${
                              pip <= stage ? 'bg-[#10b981]' : 'bg-white/15'
                            }`}
                          />
                        ))}
                      </div>
                    </div>

                    {nextCost === null ? (
                      <div className="min-h-[38px] px-3 bg-[#10b981]/15 border border-[#10b981]/40 text-xs font-semibold text-[#10b981] flex items-center justify-center">
                        Max Stage Installed
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={!canAfford || upgradingKey !== null}
                        onClick={() => onPurchaseUpgrade(activeSpec.id, def.key)}
                        className={`min-h-[38px] px-3 text-xs font-semibold border flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap ${
                          canAfford && upgradingKey === null
                            ? 'bg-[#e63946] hover:bg-[#dc2626] border-[#e63946] text-[#f5f2eb] cursor-pointer'
                            : 'bg-[#171c26] border-white/10 text-[#64748b] cursor-not-allowed'
                        }`}
                      >
                        <Coins className="w-3.5 h-3.5" />
                        <span>{busy ? 'Installing...' : `Upgrade · ${nextCost} CR`}</span>
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Speed Limiter (reduce top speed up to current upgraded limit) */}
            <div className="p-3 bg-[#0c0e12] border border-white/12 flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex flex-col">
                  <span className="text-xs font-bold text-[#f5f2eb]">Speed Limiter</span>
                  <span className="text-[11px] text-[#94a3b8]">
                    Lower top speed only. Upgrade Engine to raise limit.
                  </span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="font-mono-num text-xs font-bold text-[#f59e0b]">
                    {tunedMaxSpeedKmh} / {effectiveSpec.maxSpeedKmh} km/h
                  </span>
                  {isSpeedLimited && (
                    <button
                      type="button"
                      onClick={() => handleSpeedLimitChange(effectiveSpec.maxSpeedKmh)}
                      className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider border border-white/20 text-[#cbd5e1] hover:text-[#f5f2eb] hover:border-white/40 cursor-pointer"
                    >
                      Max
                    </button>
                  )}
                </div>
              </div>
              <input
                type="range"
                aria-label={`${activeSpec.name} speed limit`}
                min={Math.min(MIN_SPEED_LIMIT_KMH, effectiveSpec.maxSpeedKmh)}
                max={effectiveSpec.maxSpeedKmh}
                step={1}
                value={tunedMaxSpeedKmh}
                onChange={(e) => handleSpeedLimitChange(Number(e.target.value))}
                className="w-full accent-[#f59e0b] cursor-pointer"
              />
            </div>
          </div>

          {/* Customization Controls */}
          <div className={`border-t border-white/10 pt-4 flex flex-col gap-4 ${!isActiveUnlocked ? 'opacity-55 pointer-events-none select-none' : ''}`}>
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium tracking-[0.16em] text-[#94a3b8] uppercase">
                Customize {activeSpec.name}
              </span>
              <button
                type="button"
                onClick={() => onResetCustomization(activeSpec.id)}
                className="min-h-[36px] px-2.5 text-xs text-[#94a3b8] hover:text-[#f5f2eb] flex items-center gap-1.5 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Reset Stock</span>
              </button>
            </div>

            {/* Paint Finish */}
            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium text-[#cbd5e1]">Paint Color</span>
              <div className="flex flex-wrap gap-2">
                {PAINT_SWATCHES.map((sw) => {
                  const active = activeCustom.paintColor === sw.hex;
                  return (
                    <button
                      key={sw.hex}
                      type="button"
                      title={sw.name}
                      aria-label={`Paint ${sw.name}`}
                      onClick={() => patchCustom({ paintColor: sw.hex })}
                      className={`h-10 w-10 border-2 transition-transform cursor-pointer ${
                        active ? 'border-[#f5f2eb] scale-105' : 'border-white/20 hover:border-white/50'
                      }`}
                      style={{ backgroundColor: sw.hex }}
                    />
                  );
                })}
              </div>
            </div>

            {/* Racing Stripe Style & Color */}
            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium text-[#cbd5e1]">Racing Stripe</span>
              <div className="flex flex-wrap gap-1.5">
                {STRIPE_OPTIONS.map((opt) => {
                  const active = activeCustom.stripeStyle === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => patchCustom({ stripeStyle: opt.id })}
                      className={`min-h-[40px] px-3 text-xs font-medium border cursor-pointer whitespace-nowrap ${
                        active
                          ? 'bg-[#f5f2eb] text-[#0c0e12] border-[#f5f2eb]'
                          : 'bg-[#0c0e12] text-[#cbd5e1] border-white/15 hover:border-white/35'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
              {activeCustom.stripeStyle !== 'none' && (
                <div className="flex flex-wrap gap-2 pt-1">
                  {STRIPE_COLORS.map((sc) => {
                    const active = activeCustom.stripeColor === sc.hex;
                    return (
                      <button
                        key={sc.hex}
                        type="button"
                        title={`Stripe ${sc.name}`}
                        aria-label={`Stripe color ${sc.name}`}
                        onClick={() => patchCustom({ stripeColor: sc.hex })}
                        className={`h-8 w-8 border-2 cursor-pointer ${
                          active ? 'border-[#f59e0b] scale-105' : 'border-white/20'
                        }`}
                        style={{ backgroundColor: sc.hex }}
                      />
                    );
                  })}
                </div>
              )}
            </div>

            {/* Spoiler & Wheels */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-[#cbd5e1]">Spoiler Style</span>
                <div className="grid grid-cols-2 gap-1.5">
                  {SPOILER_OPTIONS.map((opt) => {
                    const active = activeCustom.spoilerStyle === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => patchCustom({ spoilerStyle: opt.id })}
                        className={`min-h-[40px] px-2.5 text-xs font-medium border cursor-pointer whitespace-nowrap ${
                          active
                            ? 'bg-[#e63946] text-[#f5f2eb] border-[#e63946]'
                            : 'bg-[#0c0e12] text-[#cbd5e1] border-white/15 hover:border-white/35'
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-[#cbd5e1]">Wheel Style</span>
                <div className="grid grid-cols-2 gap-1.5">
                  {WHEEL_OPTIONS.map((opt) => {
                    const active = activeCustom.wheelStyle === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => patchCustom({ wheelStyle: opt.id })}
                        className={`min-h-[40px] px-2.5 text-xs font-medium border flex items-center gap-2 cursor-pointer whitespace-nowrap ${
                          active
                            ? 'bg-[#f59e0b] text-[#0c0e12] border-[#f59e0b] font-semibold'
                            : 'bg-[#0c0e12] text-[#cbd5e1] border-white/15 hover:border-white/35'
                        }`}
                      >
                        <span
                          className="w-2.5 h-2.5 rounded-full border border-black/30 shrink-0"
                          style={{ backgroundColor: opt.rimHex }}
                        />
                        <span className="truncate">{opt.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Sticky Drawer Footer */}
        <div className="px-4 sm:px-6 py-3.5 border-t border-white/10 bg-[#0d1017] pb-safe shrink-0 flex items-center justify-between gap-4">
          <div className="text-xs text-[#cbd5e1] truncate">
            Active Ride: <strong className="text-[#f5f2eb]">{getCarSpec(selectedCar).name}</strong> ·{' '}
            <span className="font-mono-num text-[#f59e0b]">
              {getEffectiveMaxSpeedKmh(
                computeUpgradedSpec(getCarSpec(selectedCar), upgrades[selectedCar] ?? DEFAULT_CAR_UPGRADES).maxSpeedKmh,
                customizations[selectedCar] ?? getCarSpec(selectedCar).defaultCustomization
              )} km/h
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[44px] px-6 bg-[#e63946] hover:bg-[#dc2626] text-[#f5f2eb] font-display text-lg font-bold tracking-wider uppercase flex items-center gap-2 cursor-pointer whitespace-nowrap"
          >
            <Check className="w-4 h-4" />
            <span>Confirm Ride</span>
          </button>
        </div>
      </aside>
    </div>
  );
};
