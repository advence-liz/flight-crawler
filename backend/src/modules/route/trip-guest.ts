import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';

export const GUEST_COOKIE = 'sx_trip_guest';
export const GUEST_COOKIE_PATH = '/api/routes/ai-trip/guest';
export const GUEST_DAILY_MESSAGES = 20;
export const GUEST_IP_DAILY_MESSAGES = 60;
export const GUEST_COOKIE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

const GUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SIGNING_CONTEXT = 'suixinfei-trip-guest-cookie-v1';

export type GuestConfig = { origin: string; secret: string; secure: boolean };

export function guestConfig(env: NodeJS.ProcessEnv = process.env): GuestConfig | undefined {
  if (env.SITE_AUTH_ENABLED !== 'true') return;
  const secret = env.SITE_AUTH_SECRET?.trim();
  const origin = env.SITE_AUTH_ORIGIN?.trim();
  if (!secret || secret.length < 32 || !origin) return;
  let url: URL;
  try { url = new URL(origin); } catch { return; }
  if (url.origin !== origin) return;
  const localHttp = env.NODE_ENV !== 'production' && url.protocol === 'http:'
    && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !localHttp) return;
  return { origin, secret, secure: url.protocol === 'https:' };
}

function signingKey(secret: string) {
  return createHmac('sha256', secret).update(SIGNING_CONTEXT).digest();
}

function signature(guestId: string, secret: string) {
  return createHmac('sha256', signingKey(secret)).update(guestId).digest('base64url');
}

function readCookie(header: string | undefined) {
  for (const part of (header ?? '').split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === GUEST_COOKIE) return part.slice(separator + 1).trim();
  }
}

function verifyCookie(token: string | undefined, secret: string) {
  if (!token) return;
  const separator = token.indexOf('.');
  if (separator <= 0 || token.indexOf('.', separator + 1) >= 0) return;
  const guestId = token.slice(0, separator);
  const supplied = token.slice(separator + 1);
  if (!GUEST_ID.test(guestId) || !supplied) return;
  const expected = signature(guestId, secret);
  const left = Buffer.from(supplied);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return;
  return guestId;
}

function cookieHeader(guestId: string, config: GuestConfig) {
  const token = `${guestId}.${signature(guestId, config.secret)}`;
  return `${GUEST_COOKIE}=${token}; Path=${GUEST_COOKIE_PATH}; HttpOnly; SameSite=Lax; Max-Age=${GUEST_COOKIE_MAX_AGE_SECONDS}${config.secure ? '; Secure' : ''}`;
}

export function requireGuestConfig(env: NodeJS.ProcessEnv = process.env) {
  const config = guestConfig(env);
  if (!config) throw new ServiceUnavailableException('游客体验未启用');
  return config;
}

export function resolveGuest(req: Request, env: NodeJS.ProcessEnv = process.env) {
  const config = requireGuestConfig(env);
  const existingId = verifyCookie(readCookie(req.headers.cookie), config.secret);
  if (existingId) return { id: existingId, config, cookie: undefined as string | undefined };
  const id = randomUUID();
  return { id, config, cookie: cookieHeader(id, config) };
}

export function assertGuestOrigin(req: Request, config: GuestConfig) {
  if (req.headers.origin !== config.origin) throw new ForbiddenException('请求来源无效');
}

export function guestIpHash(req: Request, config: GuestConfig) {
  const address = req.ip || req.socket.remoteAddress || 'unknown';
  return createHmac('sha256', signingKey(config.secret)).update(`ip:${address}`).digest('hex');
}

export function guestOwner(guestId: string) {
  return `guest:${guestId}`;
}
