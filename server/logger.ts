import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';

export type LogLevel = 'info' | 'warn' | 'error';

export interface RequestWithId extends Request {
  requestId?: string;
}

const MAX_LOG_STR = 320;
const QUIET_TEST_LOGS = process.env.NODE_ENV === 'test' && process.env.REDLINE_TEST_LOGS !== '1';

function sanitizeFields(fields?: Record<string, unknown>): Record<string, unknown> {
  if (!fields) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    const lk = k.toLowerCase();
    if (
      lk.includes('password') ||
      lk.includes('secret') ||
      lk === 'token' ||
      lk === 'authorization' ||
      lk === 'cookie' ||
      lk === 'sessionid'
    ) {
      out[k] = '[REDACTED]';
      continue;
    }
    if (v instanceof Error) {
      out[k] = { name: v.name, message: v.message.slice(0, MAX_LOG_STR) };
      continue;
    }
    if (typeof v === 'string' && v.length > MAX_LOG_STR) {
      out[k] = `${v.slice(0, MAX_LOG_STR)}…`;
      continue;
    }
    out[k] = v;
  }
  return out;
}

export function emitLog(
  level: LogLevel,
  event: string,
  fields?: Record<string, unknown>,
  req?: RequestWithId
): void {
  if (QUIET_TEST_LOGS && level !== 'error') {
    return;
  }
  const entry: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    event,
    ...(req?.requestId ? { requestId: req.requestId } : {}),
    ...sanitizeFields(fields),
  };
  const line = JSON.stringify(entry);
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export function logInfo(event: string, fields?: Record<string, unknown>, req?: RequestWithId): void {
  emitLog('info', event, fields, req);
}

export function logWarn(event: string, fields?: Record<string, unknown>, req?: RequestWithId): void {
  emitLog('warn', event, fields, req);
}

export function logError(event: string, fields?: Record<string, unknown>, req?: RequestWithId): void {
  emitLog('error', event, fields, req);
}

export function requestIdMiddleware(req: RequestWithId, res: Response, next: NextFunction): void {
  const incoming = req.headers['x-request-id'];
  const cleanIncoming =
    typeof incoming === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(incoming.trim())
      ? incoming.trim()
      : null;
  const requestId = cleanIncoming ?? crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  const startedAt = Date.now();
  res.on('finish', () => {
    if (!req.path.startsWith('/api/')) return;
    if (req.path === '/api/health' && res.statusCode < 400) return;
    const durationMs = Date.now() - startedAt;
    const level: LogLevel = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
    emitLog(
      level,
      'http_request',
      {
        method: req.method,
        path: req.path,
        status: res.statusCode,
        durationMs,
      },
      req
    );
  });

  next();
}
