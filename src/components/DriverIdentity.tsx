import React from 'react';
import { BadgeCheck, Crown } from 'lucide-react';
import { isFounderUsername } from '../game/types';

interface DriverIdentityProps {
  username: string;
  showAt?: boolean;
  compact?: boolean;
  className?: string;
  nameClassName?: string;
}

/**
 * Renders a driver handle with the exclusive Founder badge and verified tick
 * strictly for @Usayd (exact case-insensitive match).
 */
export const DriverIdentity: React.FC<DriverIdentityProps> = ({
  username,
  showAt = true,
  compact = false,
  className = '',
  nameClassName = '',
}) => {
  const isFounder = isFounderUsername(username);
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
