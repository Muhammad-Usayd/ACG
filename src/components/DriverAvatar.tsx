import React from 'react';
import { User } from 'lucide-react';
import { API_URL } from '../api';
import { resolveAvatarSrc } from '../game/avatars';

interface DriverAvatarProps {
  avatar?: string | null;
  username?: string;
  sizeClass?: string;
  iconClass?: string;
}

export const DriverAvatar: React.FC<DriverAvatarProps> = ({
  avatar,
  username,
  sizeClass = 'w-6 h-6',
  iconClass = 'w-3.5 h-3.5 text-[#10b981]',
}) => {
  const src = resolveAvatarSrc(avatar, API_URL);

  if (src) {
    return (
      <img
        src={src}
        alt={username ? `${username}'s profile picture` : 'Driver profile picture'}
        className={`${sizeClass} object-cover border border-white/20 bg-[#0c0e12] shrink-0`}
      />
    );
  }

  return (
    <span
      className={`${sizeClass} border border-white/15 bg-[#0c0e12] flex items-center justify-center shrink-0`}
    >
      <User className={iconClass} />
    </span>
  );
};
