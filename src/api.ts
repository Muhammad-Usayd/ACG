const rawEnvUrl = (import.meta.env.VITE_API_URL as string | undefined)?.trim() || '';
const isPlaceholderUrl = /your-backend-url\.onrender\.com/i.test(rawEnvUrl);

export const API_URL = isPlaceholderUrl ? '' : rawEnvUrl.replace(/\/$/, '');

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
