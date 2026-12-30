import React, { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';

interface PasswordInputWithStrengthProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  autoComplete: string;
  showStrength?: boolean;
  required?: boolean;
  toggleAriaLabel?: string;
}

export function getPasswordStrength(pw: string): { label: string; score: number; color: string } {
  if (!pw) return { label: '', score: 0, color: 'bg-white/10' };
  let score = 0;
  if (pw.length >= 8) score += 1;
  if (pw.length >= 12) score += 1;
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score += 1;
  if (/\d/.test(pw) || /[^a-zA-Z0-9]/.test(pw)) score += 1;
  if (/^(.)\1+$/.test(pw)) score = 0;

  if (score <= 1) return { label: 'Weak', score: 1, color: 'bg-[#ef4444]' };
  if (score === 2) return { label: 'Fair', score: 2, color: 'bg-[#f59e0b]' };
  if (score === 3) return { label: 'Good', score: 3, color: 'bg-[#38bdf8]' };
  return { label: 'Strong', score: 4, color: 'bg-[#10b981]' };
}

export const PasswordInputWithStrength: React.FC<PasswordInputWithStrengthProps> = ({
  label,
  value,
  onChange,
  placeholder,
  autoComplete,
  showStrength = false,
  required = false,
  toggleAriaLabel,
}) => {
  const [visible, setVisible] = useState(false);
  const strength = showStrength ? getPasswordStrength(value) : null;
  const fallbackLabel = toggleAriaLabel ?? label.toLowerCase();
  const ariaLabel = visible ? `Hide ${fallbackLabel}` : `Show ${fallbackLabel}`;

  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-xs font-medium text-[#cbd5e1]">{label}</span>
      <div className="relative flex items-center">
        <input
          type={visible ? 'text' : 'password'}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          autoComplete={autoComplete}
          maxLength={72}
          required={required}
          className="w-full h-11 pl-3.5 pr-11 bg-[#0c0e12] border border-white/15 text-[#f5f2eb] text-sm focus:outline-none focus:border-[#e63946]"
        />
        <button
          type="button"
          onClick={() => setVisible((prev) => !prev)}
          aria-label={ariaLabel}
          title={ariaLabel}
          className="absolute right-0 top-0 h-11 w-11 flex items-center justify-center text-[#94a3b8] hover:text-[#f5f2eb] cursor-pointer"
        >
          {visible ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
        </button>
      </div>
      {showStrength && strength && (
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
            <span>Minimum 8 characters (8–72). Mix letters and numbers for a stronger password.</span>
            {strength.label && <span className="font-semibold text-[#cbd5e1]">{strength.label}</span>}
          </div>
        </div>
      )}
    </label>
  );
};
