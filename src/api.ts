const rawApiUrl = (import.meta.env.VITE_API_URL as string | undefined)?.trim() || '';

export const API_URL = rawApiUrl.replace(/\/$/, '');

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
