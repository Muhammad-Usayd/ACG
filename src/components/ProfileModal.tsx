// src/components/ProfileModal.tsx
import React, { useRef, useState } from 'react';
import { X, Save, Eye, EyeOff, Upload, Trash2, User } from 'lucide-react';
import { API_URL, apiFetch } from '../api';
import {
  AVATAR_PRESETS,
  processUploadedAvatar,
  resolveAvatarSrc,
} from '../game/avatars';
import { AuthUser } from '../game/types';
import { DriverIdentity } from './DriverIdentity';

interface ProfileModalProps {
  authToken: string;
  authUser: AuthUser;
  onClose: () => void;
  onUpdated: (token: string, user: AuthUser, sessionId?: string) => void;
}

export const ProfileModal: React.FC<ProfileModalProps> = ({
  authToken,
  authUser,
  onClose,
  onUpdated,
}) => {
  const [username, setUsername] = useState(authUser.username);
  const [selectedAvatar, setSelectedAvatar] = useState<string | null>(authUser.avatar ?? null);
  const [avatarError, setAvatarError] = useState<string | null>(null);

  const [changePassword, setChangePassword] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showCurrentPassword, setShowCurrentPassword] = useState(false);
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const previewAvatarSrc = resolveAvatarSrc(selectedAvatar);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setAvatarError(null);
    try {
      const dataUrl = await processUploadedAvatar(file);
      setSelectedAvatar(dataUrl);
    } catch (err) {
      setAvatarError(err instanceof Error ? err.message : 'Unable to load image.');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmedUser = username.trim();
    if (trimmedUser.length < 3 || trimmedUser.length > 20 || !/^[a-zA-Z0-9_]+$/.test(trimmedUser)) {
      setError('Username must be 3–20 letters, numbers, or underscores.');
      return;
    }

    if (changePassword) {
      if (!currentPassword) {
        setError('Enter your current password to set a new password.');
        return;
      }
      if (newPassword.length < 6) {
        setError('New password must be at least 6 characters.');
        return;
      }
      if (newPassword !== confirmPassword) {
        setError('New passwords do not match.');
        return;
      }
    }

    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = {
        username: trimmedUser,
        avatar: selectedAvatar,
      };
      if (changePassword && newPassword.length > 0) {
        payload.currentPassword = currentPassword;
        payload.newPassword = newPassword;
      }

      const res = await apiFetch(`${API_URL}/api/auth/profile`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify(payload),
      });

      const rawText = await res.text();
      let data: { token?: string; sessionId?: string; user?: AuthUser; error?: string } = {};
      if (rawText) {
        try {
          data = JSON.parse(rawText) as typeof data;
        } catch {
          // Non-JSON error response (e.g. proxy 502 HTML)
        }
      }
      if (!res.ok || !data.token || !data.user) {
        setError(data.error ?? `Could not update profile (HTTP ${res.status}).`);
        return;
      }

      onUpdated(data.token, data.user, data.sessionId);
    } catch {
      setError('Network error while connecting to server.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-30 flex items-center justify-center bg-[#090b10]/85 p-4 sm:p-6 overflow-y-auto">
      <div className="w-full max-w-md bg-[#12151d] border border-white/15 p-6 sm:p-8 flex flex-col gap-5 my-auto">
        <div className="flex items-start justify-between gap-4">
          <div>
            <span className="text-[11px] font-medium tracking-[0.16em] text-[#94a3b8] uppercase">
              Driver Account
            </span>
            <h2 className="font-display text-3xl sm:text-4xl font-extrabold italic tracking-tight text-[#f5f2eb] mt-0.5">
              Edit Profile
            </h2>
            <div className="mt-1.5">
              <DriverIdentity
                username={authUser.username}
                isFounder={authUser.isFounder}
                nameClassName="text-sm font-semibold text-[#cbd5e1]"
              />
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close edit profile modal"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center border border-white/15 bg-[#181c26] text-[#cbd5e1] hover:text-white cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          {/* Profile Picture Editor */}
          <div className="flex flex-col gap-2.5 p-3.5 bg-[#0c0e12] border border-white/12">
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-medium text-[#cbd5e1]">Profile Picture</span>
              {selectedAvatar && (
                <button
                  type="button"
                  onClick={() => {
                    setSelectedAvatar(null);
                    setAvatarError(null);
                  }}
                  className="text-[11px] text-[#94a3b8] hover:text-[#f5f2eb] flex items-center gap-1 cursor-pointer"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>Clear</span>
                </button>
              )}
            </div>

            <div className="flex items-center gap-3">
              <div className="w-12 h-12 border border-white/20 bg-[#151924] flex items-center justify-center overflow-hidden shrink-0">
                {previewAvatarSrc ? (
                  <img
                    src={previewAvatarSrc}
                    alt="Profile picture preview"
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <User className="w-5 h-5 text-[#64748b]" />
                )}
              </div>

              <div className="flex-1 flex flex-col gap-1.5 min-w-0">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={handleFileChange}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="min-h-[38px] px-3 bg-[#181c26] hover:bg-[#222836] border border-white/15 text-xs font-semibold text-[#f5f2eb] flex items-center justify-center gap-2 cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5 text-[#f59e0b]" />
                  <span>Upload Your Picture</span>
                </button>
                <span className="text-[10px] text-[#94a3b8]">
                  PNG, JPG, or WebP · or pick from the drivers below
                </span>
              </div>
            </div>

            <div className="grid grid-cols-6 gap-2 pt-1">
              {AVATAR_PRESETS.map((preset) => {
                const active = selectedAvatar === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => {
                      setAvatarError(null);
                      setSelectedAvatar(active ? null : preset.id);
                    }}
                    title={preset.label}
                    aria-label={`Select ${preset.label} profile picture`}
                    aria-pressed={active}
                    className={`aspect-square border overflow-hidden cursor-pointer transition-all ${
                      active
                        ? 'border-[#e63946] ring-1 ring-[#e63946] scale-105'
                        : 'border-white/15 hover:border-white/40 opacity-85 hover:opacity-100'
                    }`}
                  >
                    <img
                      src={preset.dataUrl}
                      alt={preset.label}
                      className="w-full h-full object-cover"
                    />
                  </button>
                );
              })}
            </div>

            {avatarError && (
              <p role="alert" className="text-[11px] text-[#fca5a5]">
                {avatarError}
              </p>
            )}
          </div>

          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-[#cbd5e1]">Username</span>
            <input
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="e.g. nitro_apex"
              autoComplete="username"
              maxLength={20}
              className="h-11 px-3.5 bg-[#0c0e12] border border-white/15 text-[#f5f2eb] text-sm focus:outline-none focus:border-[#e63946]"
              required
            />
          </label>

          {/* Optional Password Change Toggle */}
          <div className="flex flex-col gap-3 border-t border-white/10 pt-3">
            <button
              type="button"
              onClick={() => {
                setChangePassword((prev) => !prev);
                setCurrentPassword('');
                setNewPassword('');
                setConfirmPassword('');
                setShowCurrentPassword(false);
                setShowNewPassword(false);
                setShowConfirmPassword(false);
                setError(null);
              }}
              className="self-start text-xs font-semibold text-[#f59e0b] hover:text-[#fbbf24] cursor-pointer"
            >
              {changePassword ? 'Cancel password change' : 'Change password'}
            </button>

            {changePassword && (
              <>
                <label className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-[#cbd5e1]">Current Password</span>
                  <div className="relative flex items-center">
                    <input
                      type={showCurrentPassword ? 'text' : 'password'}
                      value={currentPassword}
                      onChange={(e) => setCurrentPassword(e.target.value)}
                      placeholder="Enter current password"
                      autoComplete="current-password"
                      maxLength={72}
                      className="w-full h-11 pl-3.5 pr-11 bg-[#0c0e12] border border-white/15 text-[#f5f2eb] text-sm focus:outline-none focus:border-[#e63946]"
                    />
                    <button
                      type="button"
                      onClick={() => setShowCurrentPassword((prev) => !prev)}
                      aria-label={showCurrentPassword ? 'Hide current password' : 'Show current password'}
                      className="absolute right-0 top-0 h-11 w-11 flex items-center justify-center text-[#94a3b8] hover:text-[#f5f2eb] cursor-pointer"
                    >
                      {showCurrentPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </label>

                <label className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-[#cbd5e1]">New Password</span>
                  <div className="relative flex items-center">
                    <input
                      type={showNewPassword ? 'text' : 'password'}
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      placeholder="Minimum 6 characters"
                      autoComplete="new-password"
                      maxLength={72}
                      className="w-full h-11 pl-3.5 pr-11 bg-[#0c0e12] border border-white/15 text-[#f5f2eb] text-sm focus:outline-none focus:border-[#e63946]"
                    />
                    <button
                      type="button"
                      onClick={() => setShowNewPassword((prev) => !prev)}
                      aria-label={showNewPassword ? 'Hide new password' : 'Show new password'}
                      className="absolute right-0 top-0 h-11 w-11 flex items-center justify-center text-[#94a3b8] hover:text-[#f5f2eb] cursor-pointer"
                    >
                      {showNewPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </label>

                <label className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-[#cbd5e1]">Confirm New Password</span>
                  <div className="relative flex items-center">
                    <input
                      type={showConfirmPassword ? 'text' : 'password'}
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder="Re-enter new password"
                      autoComplete="new-password"
                      maxLength={72}
                      className="w-full h-11 pl-3.5 pr-11 bg-[#0c0e12] border border-white/15 text-[#f5f2eb] text-sm focus:outline-none focus:border-[#e63946]"
                    />
                    <button
                      type="button"
                      onClick={() => setShowConfirmPassword((prev) => !prev)}
                      aria-label={showConfirmPassword ? 'Hide confirm new password' : 'Show confirm new password'}
                      className="absolute right-0 top-0 h-11 w-11 flex items-center justify-center text-[#94a3b8] hover:text-[#f5f2eb] cursor-pointer"
                    >
                      {showConfirmPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </label>
              </>
            )}
          </div>

          {error && (
            <div role="alert" className="text-xs text-[#fca5a5] bg-[#ef4444]/15 border border-[#ef4444]/40 px-3 py-2">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="h-12 px-6 bg-[#e63946] hover:bg-[#dc2626] disabled:opacity-60 text-[#f5f2eb] font-display text-lg font-bold tracking-wider uppercase flex items-center justify-center gap-2 transition-colors cursor-pointer"
          >
            <Save className="w-4 h-4" />
            <span>{submitting ? 'Saving...' : 'Save Profile'}</span>
          </button>
        </form>
      </div>
    </div>
  );
};