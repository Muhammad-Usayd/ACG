import React, { useRef, useState } from 'react';
import { X, UserCheck, UserPlus, Eye, EyeOff, Upload, Trash2 } from 'lucide-react';
import { API_URL, apiFetch, readJsonResponse } from '../api';
import {
  AVATAR_PRESETS,
  processUploadedAvatar,
  resolveAvatarSrc,
} from '../game/avatars';
import { AuthUser, CloudGarageState } from '../game/types';

interface AuthModalProps {
  initialMode?: 'login' | 'register';
  contextMessage?: string | null;
  guestGarage?: CloudGarageState;
  onClose: () => void;
  onAuthenticated: (token: string, user: AuthUser) => void;
}

function getPasswordStrength(pw: string): { label: string; score: number; color: string } {
  if (!pw) return { label: '', score: 0, color: 'bg-white/10' };
  let score = 0;
  if (pw.length >= 10) score += 1;
  if (pw.length >= 14) score += 1;
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score += 1;
  if (/\d/.test(pw) || /[^a-zA-Z0-9]/.test(pw)) score += 1;
  if (/^(.)\1+$/.test(pw)) score = 0;

  if (score <= 1) return { label: 'Weak', score: 1, color: 'bg-[#ef4444]' };
  if (score === 2) return { label: 'Fair', score: 2, color: 'bg-[#f59e0b]' };
  if (score === 3) return { label: 'Good', score: 3, color: 'bg-[#38bdf8]' };
  return { label: 'Strong', score: 4, color: 'bg-[#10b981]' };
}

export const AuthModal: React.FC<AuthModalProps> = ({
  initialMode = 'login',
  contextMessage,
  guestGarage,
  onClose,
  onAuthenticated,
}) => {
  const [mode, setMode] = useState<'login' | 'register'>(initialMode);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [selectedAvatar, setSelectedAvatar] = useState<string | null>(null);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const previewAvatarSrc = resolveAvatarSrc(selectedAvatar, API_URL);
  const strength = getPasswordStrength(password);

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

    if (mode === 'register') {
      if (password.length < 10 || password.length > 72) {
        setError('Password must be 10–72 characters.');
        return;
      }
      if (/^(.)\1+$/.test(password)) {
        setError('Password cannot repeat a single character.');
        return;
      }
      if (password !== confirmPassword) {
        setError('Passwords do not match.');
        return;
      }
    } else if (password.length < 1 || password.length > 72) {
      setError('Enter your password.');
      return;
    }

    setSubmitting(true);
    try {
      const endpoint = mode === 'register' ? `${API_URL}/api/auth/register` : `${API_URL}/api/auth/login`;
      const payload =
        mode === 'register'
          ? { username: trimmedUser, password, avatar: selectedAvatar, garage: guestGarage }
          : { username: trimmedUser, password };

      const res = await apiFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await readJsonResponse<{
        token: string;
        user: AuthUser;
        error: string;
      }>(res);
      if (!res.ok || !data.token || !data.user) {
        setError(data.error ?? `Could not sign in (HTTP ${res.status}). Please try again.`);
        return;
      }
      onAuthenticated(data.token, data.user);
    } catch {
      setError('Network error while connecting to server.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="auth-modal-title"
      className="fixed inset-0 z-30 flex items-center justify-center bg-[#090b10]/85 p-4 sm:p-6 overflow-y-auto"
    >
      <div className="w-full max-w-md bg-[#12151d] border border-white/15 p-6 sm:p-8 flex flex-col gap-5 my-auto">
        <div className="flex items-start justify-between gap-4">
          <div>
            <span className="text-[11px] font-medium tracking-[0.16em] text-[#94a3b8] uppercase">
              Driver Account
            </span>
            <h2
              id="auth-modal-title"
              className="font-display text-3xl sm:text-4xl font-extrabold italic tracking-tight text-[#f5f2eb] mt-0.5"
            >
              {mode === 'login' ? 'Sign In' : 'Create Account'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close account modal"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center border border-white/15 bg-[#181c26] text-[#cbd5e1] hover:text-white cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {contextMessage && (
          <p className="text-xs text-[#f59e0b] bg-[#f59e0b]/10 border border-[#f59e0b]/30 px-3 py-2">
            {contextMessage}
          </p>
        )}

        <div className="grid grid-cols-2 gap-1 p-1 bg-[#0c0e12] border border-white/10">
          <button
            type="button"
            onClick={() => {
              setMode('login');
              setError(null);
            }}
            className={`min-h-[44px] text-xs font-semibold tracking-wider uppercase transition-colors cursor-pointer whitespace-nowrap ${
              mode === 'login'
                ? 'bg-[#e63946] text-[#f5f2eb]'
                : 'text-[#94a3b8] hover:text-[#f5f2eb]'
            }`}
          >
            Sign In
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('register');
              setError(null);
            }}
            className={`min-h-[44px] text-xs font-semibold tracking-wider uppercase transition-colors cursor-pointer whitespace-nowrap ${
              mode === 'register'
                ? 'bg-[#e63946] text-[#f5f2eb]'
                : 'text-[#94a3b8] hover:text-[#f5f2eb]'
            }`}
          >
            Create Account
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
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

          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-[#cbd5e1]">Password</span>
            <div className="relative flex items-center">
              <input
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={mode === 'register' ? 'Minimum 10 characters' : 'Enter your password'}
                autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                maxLength={72}
                className="w-full h-11 pl-3.5 pr-11 bg-[#0c0e12] border border-white/15 text-[#f5f2eb] text-sm focus:outline-none focus:border-[#e63946]"
                required
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                title={showPassword ? 'Hide password' : 'Show password'}
                className="absolute right-0 top-0 h-11 w-11 flex items-center justify-center text-[#94a3b8] hover:text-[#f5f2eb] cursor-pointer"
              >
                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
            {mode === 'register' && (
              <div className="flex flex-col gap-1 pt-0.5">
                <div className="flex gap-1" aria-hidden="true">
                  {[1, 2, 3, 4].map((step) => (
                    <span
                      key={step}
                      className={`h-1 flex-1 transition-colors ${
                        step <= strength.score ? strength.color : 'bg-white/10'
                      }`}
                    />
                  ))}
                </div>
                <div className="flex items-center justify-between text-[10px] text-[#94a3b8]">
                  <span>10–72 characters. Mix letters and numbers for a stronger password.</span>
                  {strength.label && <span className="font-semibold text-[#cbd5e1]">{strength.label}</span>}
                </div>
              </div>
            )}
          </label>

          {mode === 'register' && (
            <>
              <label className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-[#cbd5e1]">Confirm Password</span>
                <div className="relative flex items-center">
                  <input
                    type={showConfirmPassword ? 'text' : 'password'}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Repeat password"
                    autoComplete="new-password"
                    maxLength={72}
                    className="w-full h-11 pl-3.5 pr-11 bg-[#0c0e12] border border-white/15 text-[#f5f2eb] text-sm focus:outline-none focus:border-[#e63946]"
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowConfirmPassword((prev) => !prev)}
                    aria-label={showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'}
                    title={showConfirmPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-0 top-0 h-11 w-11 flex items-center justify-center text-[#94a3b8] hover:text-[#f5f2eb] cursor-pointer"
                  >
                    {showConfirmPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </label>

              <div className="flex flex-col gap-2.5 p-3.5 bg-[#0c0e12] border border-white/12">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs font-medium text-[#cbd5e1]">
                    Profile Picture <span className="text-[#94a3b8]">(Optional)</span>
                  </span>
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
                        alt="Selected profile avatar"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <UserPlus className="w-5 h-5 text-[#64748b]" />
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
            </>
          )}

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
            {mode === 'register' ? <UserPlus className="w-4 h-4" /> : <UserCheck className="w-4 h-4" />}
            <span>{submitting ? 'Please wait...' : mode === 'register' ? 'Create Account' : 'Sign In'}</span>
          </button>
        </form>

        <p className="text-[11px] text-[#94a3b8] leading-relaxed">
          Solo mode is always open to guests. An account saves your runs to the global leaderboard and lets you race friends in private rooms.
        </p>
      </div>
    </div>
  );
};
