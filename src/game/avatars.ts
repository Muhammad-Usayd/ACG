export interface AvatarPreset {
  id: string;
  label: string;
  dataUrl: string;
}

function makeHelmetSvg(
  shell: string,
  shellDark: string,
  stripe: string,
  visor: string,
  visorGlow: string,
  bg: string
): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96">
    <rect width="96" height="96" fill="${bg}"/>
    <circle cx="48" cy="48" r="42" fill="${shellDark}" opacity="0.22"/>
    <path d="M21 53 C21 28, 36 16, 54 16 C70 16, 78 27, 78 44 L78 58 C78 70, 68 79, 53 79 L32 79 C24 79, 21 71, 21 63 Z" fill="${shell}"/>
    <path d="M36 17 L48 16 L44 37 L32 37 Z" fill="${stripe}"/>
    <path d="M51 16 L58 17 L55 37 L48 37 Z" fill="#f8fafc" opacity="0.9"/>
    <path d="M40 40 L76 38 C78 45, 78 52, 74 57 L43 57 C38 57, 36 45, 40 40 Z" fill="${visor}"/>
    <path d="M45 43 L71 42 L68 48 L43 49 Z" fill="${visorGlow}" opacity="0.72"/>
    <path d="M21 57 L42 57 L48 74 L30 76 C23 76, 21 67, 21 57 Z" fill="${shellDark}"/>
    <rect x="49" y="64" width="18" height="4" rx="2" fill="#090b10" opacity="0.65"/>
    <circle cx="31" cy="51" r="4" fill="#0f172a" stroke="${stripe}" stroke-width="2"/>
  </svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

export const AVATAR_PRESETS: AvatarPreset[] = [
  {
    id: 'preset:crimson_helmet',
    label: 'Redline Ace',
    dataUrl: makeHelmetSvg('#e63946', '#991b1b', '#f59e0b', '#0f172a', '#38bdf8', '#151924'),
  },
  {
    id: 'preset:amber_visor',
    label: 'Apex Gold',
    dataUrl: makeHelmetSvg('#f59e0b', '#b45309', '#f8fafc', '#111827', '#fbbf24', '#16171d'),
  },
  {
    id: 'preset:cobalt_pro',
    label: 'Cobalt GT',
    dataUrl: makeHelmetSvg('#2563eb', '#1e3a8a', '#38bdf8', '#090b10', '#93c5fd', '#101624'),
  },
  {
    id: 'preset:emerald_drift',
    label: 'Drift Mint',
    dataUrl: makeHelmetSvg('#10b981', '#065f46', '#f8fafc', '#0f172a', '#6ee7b7', '#0f1c1a'),
  },
  {
    id: 'preset:stealth_carbon',
    label: 'Night Stealth',
    dataUrl: makeHelmetSvg('#334155', '#0f172a', '#e63946', '#020617', '#f43f5e', '#0b0d12'),
  },
  {
    id: 'preset:violet_turbo',
    label: 'Hyper Violet',
    dataUrl: makeHelmetSvg('#9333ea', '#581c87', '#f472b6', '#090b10', '#e879f9', '#171122'),
  },
];

export const VALID_AVATAR_PRESETS = new Set(AVATAR_PRESETS.map((a) => a.id));
export const MAX_AVATAR_DATA_URL_LENGTH = 90_000;

const SAFE_DATA_IMAGE_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const SAFE_RELATIVE_AVATAR_URL_RE = /^\/api\/avatars\/[1-9]\d{0,11}(?:\?v=[A-Za-z0-9_-]{1,32})?$/;

export function isValidAvatarValue(raw: unknown): boolean {
  if (raw === null || raw === undefined || raw === '') return true;
  if (typeof raw !== 'string') return false;
  if (VALID_AVATAR_PRESETS.has(raw)) return true;
  return raw.length <= MAX_AVATAR_DATA_URL_LENGTH && SAFE_DATA_IMAGE_RE.test(raw);
}

export function resolveAvatarSrc(avatar?: string | null, apiBaseUrl = ''): string | null {
  if (!avatar) return null;
  const preset = AVATAR_PRESETS.find((p) => p.id === avatar);
  if (preset) return preset.dataUrl;
  if (SAFE_RELATIVE_AVATAR_URL_RE.test(avatar)) {
    const cleanBase = apiBaseUrl ? apiBaseUrl.replace(/\/$/, '') : '';
    return `${cleanBase}${avatar}`;
  }
  if (avatar.length <= MAX_AVATAR_DATA_URL_LENGTH && SAFE_DATA_IMAGE_RE.test(avatar)) {
    return avatar;
  }
  return null;
}

export async function processUploadedAvatar(file: File): Promise<string> {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
    throw new Error('Please choose a PNG, JPG, or WebP image.');
  }
  if (file.size > 5 * 1024 * 1024) {
    throw new Error('Image file must be under 5 MB.');
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not read the selected image file.'));
      el.src = objectUrl;
    });

    const natW = img.naturalWidth || img.width;
    const natH = img.naturalHeight || img.height;
    if (natW < 1 || natH < 1 || natW > 4096 || natH > 4096) {
      throw new Error('Image dimensions must be between 1×1 and 4096×4096 pixels.');
    }

    const targetSize = 160;
    const canvas = document.createElement('canvas');
    canvas.width = targetSize;
    canvas.height = targetSize;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Image processing is unavailable in this browser.');
    }

    const side = Math.min(natW, natH);
    const sx = Math.max(0, Math.floor((natW - side) / 2));
    const sy = Math.max(0, Math.floor((natH - side) / 2));
    ctx.drawImage(img, sx, sy, side, side, 0, 0, targetSize, targetSize);

    let dataUrl = canvas.toDataURL('image/webp', 0.85);
    if (!dataUrl.startsWith('data:image/webp') || dataUrl.length > MAX_AVATAR_DATA_URL_LENGTH) {
      dataUrl = canvas.toDataURL('image/jpeg', 0.82);
    }
    if (dataUrl.length > MAX_AVATAR_DATA_URL_LENGTH) {
      dataUrl = canvas.toDataURL('image/jpeg', 0.65);
    }
    if (dataUrl.length > MAX_AVATAR_DATA_URL_LENGTH) {
      throw new Error('Compressed image is still too large. Please try another photo.');
    }
    return dataUrl;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
