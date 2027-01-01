/**
 * In-memory sliding window rate limiter for Cloudflare Workers.
 *
 * Cloudflare Workers have per-isolate memory that persists across
 * requests to the same instance. Counters are lost on cold start,
 * which is acceptable — this guards against burst abuse, not
 * long-term quota enforcement.
 */

import type { Context, Next } from 'hono';
import type { Env } from '../index.js';
import { safeDecode } from '../utils/safe-decode.js';

// ---------------------------------------------------------------------------
// Core rate-limit logic
// ---------------------------------------------------------------------------

interface RateLimitEntry {
  timestamps: number[];
  /**
   * Longest window this bucket has been checked with. Buckets share one store
   * but not one window (1 minute for the API, 1 hour for magic links), so the
   * periodic prune must keep each bucket's own history.
   */
  windowMs: number;
}

const store = new Map<string, RateLimitEntry>();

const PRUNE_INTERVAL = 60_000;
let lastPrune = Date.now();

function prune(): void {
  const now = Date.now();
  if (now - lastPrune < PRUNE_INTERVAL) return;
  lastPrune = now;
  for (const [key, entry] of store) {
    const cutoff = now - entry.windowMs;
    entry.timestamps = entry.timestamps.filter((t) => t > cutoff);
    if (entry.timestamps.length === 0) store.delete(key);
  }
}

function check(key: string, max: number, windowMs: number): { ok: boolean; remaining: number; retryAfter: number } {
  const now = Date.now();
  const cutoff = now - windowMs;

  prune();

  let entry = store.get(key);
  if (!entry) {
    entry = { timestamps: [], windowMs };
    store.set(key, entry);
  } else if (windowMs > entry.windowMs) {
    entry.windowMs = windowMs;
  }

  entry.timestamps = entry.timestamps.filter((t) => t > cutoff);

  if (entry.timestamps.length >= max) {
    const oldest = entry.timestamps[0];
    const retryAfter = Math.ceil((oldest + windowMs - now) / 1000);
    return { ok: false, remaining: 0, retryAfter: Math.max(retryAfter, 1) };
  }

  entry.timestamps.push(now);
  return { ok: true, remaining: max - entry.timestamps.length, retryAfter: 0 };
}

// ---------------------------------------------------------------------------
// Paths that are unauthenticated (lower limit, keyed by IP)
// ---------------------------------------------------------------------------

const UNAUTHENTICATED_PATTERNS: Array<string | RegExp> = [
  '/webhook',
  /^\/api\/forms\/[^/]+\/submit$/,
  '/api/public/media-inquiries',
];

function isUnauthenticatedPath(path: string): boolean {
  return UNAUTHENTICATED_PATTERNS.some((p) =>
    typeof p === 'string' ? path === p : p.test(path),
  );
}

function getClientIp(c: Context): string {
  return (
    c.req.header('cf-connecting-ip') ||
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
    c.req.header('x-real-ip') ||
    '0.0.0.0'
  );
}

function getAdminCookieToken(c: Context): string | null {
  const cookie = c.req.header('Cookie');
  if (!cookie) return null;
  for (const part of cookie.split(';')) {
    const [rawName, ...rawValue] = part.trim().split('=');
    if (rawName === 'lh_admin_session') {
      const raw = rawValue.join('=') || '';
      // Cookie values are client-controlled; a malformed percent escape must
      // not throw (it would turn the request into a 500 before auth runs).
      try {
        return decodeURIComponent(raw) || null;
      } catch {
        return raw || null;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Hono middleware
// ---------------------------------------------------------------------------

const AUTHENTICATED_MAX = 1000;
const AUTHENTICATED_WINDOW = 60_000; // 1 min

const UNAUTHENTICATED_MAX = 100;
const UNAUTHENTICATED_WINDOW = 60_000; // 1 min

// Per-IP ceiling applied to token/cookie-keyed requests. Rate limiting runs
// BEFORE auth, so the token (Bearer or session cookie) is not yet validated —
// an attacker could otherwise rotate bogus tokens/cookies to mint endless
// fresh per-token buckets and bypass the IP limit. This ceiling bounds total
// throughput per IP (well above a single legitimate session's allowance) so
// rotation cannot escalate beyond it.
const IP_CEILING_MAX = 3000;
const IP_CEILING_WINDOW = 60_000; // 1 min

export async function rateLimitMiddleware(c: Context<Env>, next: Next): Promise<Response | void> {
  const path = new URL(c.req.url).pathname;

  // The control-plane-only endpoints budget themselves after signature
  // verification (see hcInternalRejectBudget): a correctly signed request is
  // never refused because of how many other requests arrived.
  if (isHcInternalRequest(c.req.method, path)) {
    return next();
  }

  // /images/incoming-* は認証付きの旧受信画像URL（auth.ts の legacyIncoming）。
  // 公開画像ではないので、キーの総当たりを防ぐため共通の回数制限に残す。
  const isPublicImageRead =
    (c.req.method === 'GET' || c.req.method === 'HEAD') &&
    path.startsWith('/images/') &&
    !safeDecode(path).startsWith('/images/incoming-');

  // Skip rate limiting for docs / public static assets
  if (
    path === '/docs' ||
    path === '/openapi.json' ||
    path.startsWith('/r/') ||
    isPublicImageRead
  ) {
    return next();
  }

  let key: string;
  let max: number;
  let windowMs: number;

  if (isUnauthenticatedPath(path)) {
    // Key by IP for unauthenticated endpoints
    key = `ip:${getClientIp(c)}`;
    max = UNAUTHENTICATED_MAX;
    windowMs = UNAUTHENTICATED_WINDOW;
  } else {
    // Key by API key for authenticated endpoints
    const authHeader = c.req.header('Authorization');
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : getAdminCookieToken(c);
    if (token) {
      // Use first 16 chars of token as key to avoid storing full secrets
      key = `key:${token.slice(0, 16)}`;
      max = AUTHENTICATED_MAX;
      windowMs = AUTHENTICATED_WINDOW;
      // Bound total per-IP throughput so an attacker cannot bypass the limiter
      // by rotating unvalidated tokens/cookies (each minting a fresh bucket).
      const ceiling = check(`ip-ceiling:${getClientIp(c)}`, IP_CEILING_MAX, IP_CEILING_WINDOW);
      if (!ceiling.ok) {
        return c.json(
          { success: false, error: 'Too many requests. Please try again later.' },
          { status: 429, headers: { 'Retry-After': String(ceiling.retryAfter) } },
        );
      }
    } else {
      // No auth header — key by IP with the lower limit
      key = `ip:${getClientIp(c)}`;
      max = UNAUTHENTICATED_MAX;
      windowMs = UNAUTHENTICATED_WINDOW;
    }
  }

  const result = check(key, max, windowMs);

  if (!result.ok) {
    return c.json(
      { success: false, error: 'Too many requests. Please try again later.' },
      { status: 429, headers: { 'Retry-After': String(result.retryAfter) } },
    );
  }

  // Proceed and attach rate-limit headers to the response
  await next();

  c.header('X-RateLimit-Remaining', String(result.remaining));
}

/** Best-effort per-isolate burst limit; not a global quota. */
export function staffBurstLimit(namespace:string,max:number) {
 return async(c:Context<Env>,next:Next)=>{
  const staff=c.get('staff');if(!staff)return c.json({error:'Unauthorized'},401);
  const verdict=check(namespace+':'+new URL(c.req.url).origin+':'+staff.id,max,60_000);
  if(!verdict.ok){c.header('Retry-After',String(verdict.retryAfter));return c.json({error:'Too many requests'},429);}return next();
 };
}

export function publicBurstLimit(namespace:string,max:number,windowMs=60_000) {
 return async(c:Context<Env>,next:Next)=>{
  const verdict=check(namespace+':'+new URL(c.req.url).origin+':'+getClientIp(c),max,windowMs);
  if(!verdict.ok){c.header('Retry-After',String(verdict.retryAfter));return c.json({error:'Too many requests'},429);}return next();
 };
}

export function checkNamedBurst(key:string,max:number,windowMs:number):boolean {return check(key,max,windowMs).ok;}

// ---------------------------------------------------------------------------
// Control-plane-only endpoints (/internal/hc/*): only requests that FAIL
// signature verification are budgeted
// ---------------------------------------------------------------------------

// These requests carry no Authorization header, so rateLimitMiddleware would
// count them in the shared per-IP bucket of unauthenticated traffic (100/min).
// The control plane reaches a tenant from addresses it shares with other
// callers, so a busy minute of unrelated requests would refuse the correctly
// signed "stop intake / may it rest / resume intake" calls — and a refused
// "resume" leaves the tenant answering 503 until the fence expires by itself.
// The routes verify the HMAC first (no storage is read before that) and spend
// this budget only for requests they reject. A source that has used up the
// budget gets 429 for further bad requests; a valid signature still passes.
export const HC_INTERNAL_REJECT_MAX = 100;
export const HC_INTERNAL_REJECT_WINDOW = 60_000; // 1 min

/** The exact method + path pairs that routes/hc-internal.ts serves. Anything else stays in the common limiter. */
export function isHcInternalRequest(method: string, path: string): boolean {
  return (path === '/internal/hc/quiesce' && method === 'GET')
    || (path === '/internal/hc/fence' && (method === 'POST' || method === 'DELETE'));
}

/** Count one rejected control-plane request. `ok: false` means the budget was already used up (answer 429). */
export function spendHcInternalReject(c: Context): { ok: boolean; retryAfter: number } {
  const { ok, retryAfter } = check(`hc-internal-reject:${getClientIp(c)}`, HC_INTERNAL_REJECT_MAX, HC_INTERNAL_REJECT_WINDOW);
  return { ok, retryAfter };
}
