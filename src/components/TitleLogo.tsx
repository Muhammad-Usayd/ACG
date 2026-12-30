import React from 'react';
import { CarCustomization, CarSpec, WHEEL_OPTIONS } from '../game/types';

export const TitleLogo: React.FC = () => {
  return (
    <div className="flex flex-col gap-1.5 sm:gap-2.5">
      <div className="flex items-center gap-2.5">
        <img
          src="/assets/images/game_app_icon.jpg"
          alt="Redline Runner Crest"
          className="w-7 h-7 object-cover border border-white/20 shadow-sm shrink-0"
        />
        <svg
          width="32"
          height="18"
          viewBox="0 0 44 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          aria-hidden="true"
          className="shrink-0"
        >
          <path d="M2 20L10 4H18L10 20H2Z" fill="#E63946" />
          <path d="M14 20L22 4H29L21 20H14Z" fill="#F59E0B" />
          <path d="M25 20L33 4H42L34 20H25Z" fill="#F5F2EB" />
        </svg>
        <span className="text-[10px] sm:text-xs font-semibold tracking-[0.22em] text-[#cbd5e1] uppercase">
          Highway Arcade Circuit
        </span>
      </div>

      <svg
        viewBox="0 0 540 116"
        className="w-full max-w-[300px] sm:max-w-[440px] h-auto overflow-visible"
        role="img"
        aria-label="Redline Runner"
      >
        <defs>
          <linearGradient id="redlineGrad" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="#F5F2EB" />
            <stop offset="72%" stopColor="#F5F2EB" />
            <stop offset="100%" stopColor="#CBD5E1" />
          </linearGradient>
        </defs>
        <text
          x="0"
          y="56"
          fill="url(#redlineGrad)"
          fontFamily="'Barlow Condensed', sans-serif"
          fontWeight="800"
          fontStyle="italic"
          fontSize="70"
          letterSpacing="-1"
        >
          REDLINE
        </text>
        <text
          x="4"
          y="104"
          fill="#E63946"
          fontFamily="'Barlow Condensed', sans-serif"
          fontWeight="800"
          fontStyle="italic"
          fontSize="54"
          letterSpacing="3"
        >
          RUNNER
        </text>
        <rect x="206" y="84" width="230" height="4" fill="#F59E0B" />
        <rect x="206" y="92" width="156" height="2" fill="#E63946" />
      </svg>
    </div>
  );
};

export const MiniCarPreview: React.FC<{
  spec: CarSpec;
  customization?: CarCustomization;
}> = ({ spec, customization }) => {
  const custom = customization ?? spec.defaultCustomization;
  const rimHex = WHEEL_OPTIONS.find((w) => w.id === custom.wheelStyle)?.rimHex ?? '#CBD5E1';

  return (
    <svg
      width="56"
      height="30"
      viewBox="0 0 56 30"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className="shrink-0"
    >
      {/* Wheels */}
      <rect x="9" y="2" width="10" height="3.5" rx="1" fill="#09090B" />
      <rect x="37" y="2" width="10" height="3.5" rx="1" fill="#09090B" />
      <rect x="9" y="24.5" width="10" height="3.5" rx="1" fill="#09090B" />
      <rect x="37" y="24.5" width="10" height="3.5" rx="1" fill="#09090B" />
      <rect x="12" y="2" width="4" height="1.5" fill={rimHex} />
      <rect x="40" y="2" width="4" height="1.5" fill={rimHex} />
      <rect x="12" y="26.5" width="4" height="1.5" fill={rimHex} />
      <rect x="40" y="26.5" width="4" height="1.5" fill={rimHex} />

      {/* Body */}
      <rect
        x="4"
        y="4"
        width="48"
        height="22"
        rx={spec.bodyStyle === 'supercar' ? 8 : spec.bodyStyle === 'pursuit' ? 4 : 6}
        fill={custom.paintColor}
      />

      {/* Racing stripe */}
      {custom.stripeStyle === 'center_dual' && (
        <>
          <rect x="5" y="11.5" width="46" height="2.8" fill={custom.stripeColor} />
          <rect x="5" y="15.7" width="46" height="2.8" fill={custom.stripeColor} />
        </>
      )}
      {custom.stripeStyle === 'rally_offset' && (
        <rect x="5" y="8" width="46" height="4.5" fill={custom.stripeColor} />
      )}
      {custom.stripeStyle === 'hood_split' && (
        <polygon points="52,10 52,20 34,17 34,13" fill={custom.stripeColor} />
      )}
      {custom.stripeStyle === 'side_trim' && (
        <>
          <rect x="8" y="4.5" width="38" height="2.2" fill={custom.stripeColor} />
          <rect x="8" y="23.3" width="38" height="2.2" fill={custom.stripeColor} />
        </>
      )}

      {/* Cabin */}
      <rect x="17" y="7" width="20" height="16" rx="3" fill="#0F172A" />
      <rect x="21" y="9" width="11" height="12" rx="2" fill="rgba(255,255,255,0.14)" />

      {/* Spoiler */}
      {custom.spoilerStyle === 'gt_wing' && <rect x="2" y="3" width="4" height="24" rx="1" fill="#09090B" />}
      {custom.spoilerStyle === 'twin_aero' && (
        <>
          <rect x="2" y="3" width="3" height="24" rx="1" fill="#09090B" />
          <rect x="6" y="4" width="2.5" height="22" rx="1" fill="#09090B" />
        </>
      )}
      {custom.spoilerStyle === 'lip' && <rect x="4" y="5" width="3.5" height="20" rx="1" fill="#18181B" />}

      {/* Headlights */}
      <rect x="49" y="6" width="3" height="5" rx="1" fill="#FEF9C3" />
      <rect x="49" y="19" width="3" height="5" rx="1" fill="#FEF9C3" />
      {/* Taillights */}
      <rect x="4" y="6" width="2" height="5" fill="#DC2626" />
      <rect x="4" y="19" width="2" height="5" fill="#DC2626" />
    </svg>
  );
};

export const CarSpotlightSvg: React.FC<{
  spec: CarSpec;
  customization: CarCustomization;
  className?: string;
}> = ({ spec, customization, className = 'w-full max-w-[260px] h-auto' }) => {
  const rimHex = WHEEL_OPTIONS.find((w) => w.id === customization.wheelStyle)?.rimHex ?? '#CBD5E1';
  const isWide = spec.bodyStyle === 'widebody' || spec.bodyStyle === 'pursuit';
  const bodyY = isWide ? 22 : 24;
  const bodyH = isWide ? 76 : 72;
  const bodyRx = spec.bodyStyle === 'supercar' ? 22 : spec.bodyStyle === 'pursuit' ? 10 : 16;

  return (
    <svg
      viewBox="0 0 240 120"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-label={`${spec.name} preview`}
      className={className}
    >
      {/* Subtle garage bay floor pad */}
      <ellipse cx="120" cy="64" rx="102" ry="44" fill="rgba(0,0,0,0.45)" />
      <line x1="16" y1="60" x2="224" y2="60" stroke="rgba(255,255,255,0.06)" strokeDasharray="4 4" />

      {/* Headlight glow */}
      <polygon points="204,34 240,18 240,102 204,86" fill="rgba(254, 243, 199, 0.12)" />

      {/* Tires */}
      <rect x="38" y={bodyY - 5} width="34" height="9" rx="3" fill="#09090B" />
      <rect x="156" y={bodyY - 5} width="34" height="9" rx="3" fill="#09090B" />
      <rect x="38" y={bodyY + bodyH - 4} width="34" height="9" rx="3" fill="#09090B" />
      <rect x="156" y={bodyY + bodyH - 4} width="34" height="9" rx="3" fill="#09090B" />

      {/* Rim Accents */}
      <rect x="46" y={bodyY - 5} width="18" height="3" rx="1" fill={rimHex} />
      <rect x="164" y={bodyY - 5} width="18" height="3" rx="1" fill={rimHex} />
      <rect x="46" y={bodyY + bodyH + 2} width="18" height="3" rx="1" fill={rimHex} />
      <rect x="164" y={bodyY + bodyH + 2} width="18" height="3" rx="1" fill={rimHex} />

      {/* Widebody Fender Flares */}
      {spec.bodyStyle === 'widebody' && (
        <>
          <rect x="34" y={bodyY - 3} width="42" height="5" rx="2" fill={customization.paintColor} />
          <rect x="152" y={bodyY - 3} width="42" height="5" rx="2" fill={customization.paintColor} />
          <rect x="34" y={bodyY + bodyH - 2} width="42" height="5" rx="2" fill={customization.paintColor} />
          <rect x="152" y={bodyY + bodyH - 2} width="42" height="5" rx="2" fill={customization.paintColor} />
        </>
      )}

      {/* Main Chassis Body */}
      <rect
        x="26"
        y={bodyY}
        width="184"
        height={bodyH}
        rx={bodyRx}
        fill={customization.paintColor}
      />

      {/* Pursuit Bullbar */}
      {spec.bodyStyle === 'pursuit' && (
        <rect x="208" y="34" width="7" height="52" rx="2" fill="#18181B" />
      )}

      {/* Racing Stripe Livery */}
      {customization.stripeStyle === 'center_dual' && (
        <>
          <rect x="28" y="49" width="180" height="8" fill={customization.stripeColor} />
          <rect x="28" y="63" width="180" height="8" fill={customization.stripeColor} />
        </>
      )}
      {customization.stripeStyle === 'rally_offset' && (
        <>
          <rect x="28" y="36" width="180" height="12" fill={customization.stripeColor} />
          <rect x="28" y="51" width="180" height="4" fill={customization.stripeColor} />
        </>
      )}
      {customization.stripeStyle === 'hood_split' && (
        <polygon points="208,42 208,78 136,68 136,52" fill={customization.stripeColor} />
      )}
      {customization.stripeStyle === 'side_trim' && (
        <>
          <rect x="38" y={bodyY + 4} width="156" height="6" fill={customization.stripeColor} />
          <rect x="38" y={bodyY + bodyH - 10} width="156" height="6" fill={customization.stripeColor} />
        </>
      )}

      {/* Cabin Glass & Roof */}
      <rect x="74" y="33" width="76" height="54" rx={spec.bodyStyle === 'supercar' ? 14 : 9} fill="#0F172A" />
      <rect x="86" y="39" width="44" height="42" rx="6" fill="rgba(255,255,255,0.14)" />

      {/* Supercar engine louvers */}
      {spec.bodyStyle === 'supercar' && (
        <>
          <rect x="44" y="42" width="18" height="3" fill="#09090B" />
          <rect x="44" y="50" width="18" height="3" fill="#09090B" />
          <rect x="44" y="67" width="18" height="3" fill="#09090B" />
          <rect x="44" y="75" width="18" height="3" fill="#09090B" />
        </>
      )}

      {/* Pursuit roof lightbar */}
      {spec.bodyStyle === 'pursuit' && (
        <>
          <rect x="102" y="38" width="9" height="22" fill="#EF4444" />
          <rect x="102" y="60" width="9" height="22" fill="#3B82F6" />
        </>
      )}

      {/* Spoiler Geometry */}
      {customization.spoilerStyle === 'lip' && (
        <rect x="26" y="29" width="10" height="62" rx="2" fill="#18181B" />
      )}
      {customization.spoilerStyle === 'gt_wing' && (
        <>
          <rect x="18" y="18" width="13" height="84" rx="2" fill="#09090B" />
          <rect x="18" y="18" width="13" height="6" fill={customization.stripeColor} />
          <rect x="18" y="96" width="13" height="6" fill={customization.stripeColor} />
        </>
      )}
      {customization.spoilerStyle === 'twin_aero' && (
        <>
          <rect x="16" y="20" width="8" height="80" rx="2" fill="#09090B" />
          <rect x="27" y="23" width="8" height="74" rx="2" fill="#09090B" />
        </>
      )}

      {/* Headlights & Taillights */}
      <rect x="204" y="30" width="6" height="14" rx="2" fill="#FEF9C3" />
      <rect x="204" y="76" width="6" height="14" rx="2" fill="#FEF9C3" />
      <rect x="26" y="31" width="4" height="15" rx="1" fill="#DC2626" />
      <rect x="26" y="74" width="4" height="15" rx="1" fill="#DC2626" />
    </svg>
  );
};
