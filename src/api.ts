const rawEnvUrl = (import.meta.env.VITE_API_URL as string | undefined)?.trim() || '';

function resolveApiUrl(raw: string): string {
  if (!raw) return '';
  if (/your-backend-url\.onrender\.com/i.test(raw)) return '';
  if (!/^https?:\/\//i.test(raw)) return '';
  try {
    const parsed = new URL(raw);
    if (/\.netlify\.app$/i.test(parsed.hostname)) return '';
    if (typeof window !== 'undefined' && parsed.host === window.location.host) return '';
    return raw.replace(/\/$/, '');
  } catch {
    return '';
  }
}

export const API_URL = resolveApiUrl(rawEnvUrl);

function resolveWsUrl(): string {
  if (API_URL) {
    const wsBase = API_URL.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://');
    return `${wsBase}/ws`;
  }
  if (typeof window !== 'undefined') {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${window.location.host}/ws`;
  }
  return '/ws';
}

export const WS_URL = resolveWsUrl();

export function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has('X-Requested-With')) {
    headers.set('X-Requested-With', 'RedlineRunner');
  }
  return fetch(input, {
    ...init,
    credentials: 'include',
    headers,
  });
}
