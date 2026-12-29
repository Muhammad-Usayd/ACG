import React from 'react';
import { BadgeCheck, Crown } from 'lucide-react';

interface DriverIdentityProps {
  username: string;
  isFounder?: boolean;
  showAt?: boolean;
  compact?: boolean;
  className?: string;
  nameClassName?: string;
}

/**
 * Renders a driver handle with the exclusive Founder badge and verified tick
 * driven by the server-authoritative `isFounder` flag.
 */
export const DriverIdentity: React.FC<DriverIdentityProps> = ({
  username,
  isFounder = false,
  showAt = true,
  compact = false,
  className = '',
  nameClassName = '',
}) => {
  return (
    <span className={`inline-flex items-center gap-1.5 min-w-0 ${className}`}>
      <span className={`truncate ${nameClassName}`}>
        {showAt ? '@' : ''}
        {username}
      </span>
      {isFounder && (
        <>
          <BadgeCheck
            className={`${compact ? 'w-3.5 h-3.5' : 'w-4 h-4'} text-sky-400 shrink-0`}
            aria-label="Verified founder"
          />
          <span
            className={`inline-flex items-center gap-0.5 shrink-0 font-bold uppercase tracking-wider border border-amber-400/50 bg-amber-400/15 text-amber-300 ${
              compact ? 'text-[9px] px-1 py-0.2 rounded-[2px]' : 'text-[10px] px-1.5 py-0.5 rounded-[2px]'
            }`}
          >
            <Crown className={compact ? 'w-2.5 h-2.5' : 'w-3 h-3'} />
            Founder
          </span>
        </>
      )}
    </span>
  );
};
