const rawEnvUrl = (import.meta.env.VITE_API_URL as string | undefined)?.trim() || '';

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]';
}

function resolveApiUrl(raw: string): string {
  if (!raw) return '';
  if (/your-backend-url\.onrender\.com/i.test(raw)) return '';
  if (!/^https?:\/\//i.test(raw)) return '';
  try {
    const parsed = new URL(raw);
    if (/\.netlify\.app$/i.test(parsed.hostname)) return '';
    if (typeof window !== 'undefined' && parsed.host === window.location.host) return '';

    const isHttps = parsed.protocol === 'https:';
    const isAllowedDevHttp =
      parsed.protocol === 'http:' && !import.meta.env.PROD && isLoopbackHost(parsed.hostname);

    if (!isHttps && !isAllowedDevHttp) {
      return '';
    }
    return raw.replace(/\/$/, '');
  } catch {
    return '';
  }
}

export const API_URL = resolveApiUrl(rawEnvUrl);

function resolveWsUrl(): string {
  if (API_URL) {
    if (/^https:\/\//i.test(API_URL)) {
      return `${API_URL.replace(/^https:\/\//i, 'wss://')}/ws`;
    }
    if (!import.meta.env.PROD && /^http:\/\//i.test(API_URL)) {
      return `${API_URL.replace(/^http:\/\//i, 'ws://')}/ws`;
    }
    return '';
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

export async function readJsonResponse<T extends object>(res: Response): Promise<Partial<T>> {
  const rawText = await res.text();
  if (!rawText) return {};
  try {
    return JSON.parse(rawText) as Partial<T>;
  } catch {
    return {};
  }
}
