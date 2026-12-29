import { afterEach, describe, expect, test, vi } from 'vitest';
import { Hono } from 'hono';
import { checkNamedBurst, rateLimitMiddleware } from './rate-limit.js';
import type { Env } from '../index.js';

function app() {
  const a = new Hono<Env>();
  a.use('*', rateLimitMiddleware);
  a.get('/api/protected', (c) => c.json({ success: true }));
  a.get('/images/:key', (c) => c.body('image'));
  a.on('HEAD', '/images/:key', (c) => c.body(null));
  a.post('/api/images', (c) => c.json({ success: true }));
  a.delete('/api/images/:key', (c) => c.json({ success: true }));
  return a;
}

const env = {} as Env['Bindings'];

describe('rate-limit IP ceiling (pre-auth token rotation)', () => {
  test('rotating unvalidated session cookies from one IP cannot bypass the limiter', async () => {
    // A unique IP isolates this test from the module-level store. Each request
    // uses a DIFFERENT bogus cookie, so the per-token bucket never trips — only
    // the per-IP ceiling (3000) should eventually return 429.
    const ip = '203.0.113.77';
    const a = app();
    let saw429 = false;

    for (let i = 0; i < 3001; i++) {
      const res = await a.request('/api/protected', {
        headers: {
          'cf-connecting-ip': ip,
          Cookie: `lh_admin_session=bogus-${i}`,
        },
      }, env);
      if (res.status === 429) {
        saw429 = true;
        break;
      }
    }

    expect(saw429).toBe(true);
  });

  test('a single legitimate token keeps its full allowance from one IP', async () => {
    const ip = '198.51.100.42';
    const a = app();
    // Well under both AUTHENTICATED_MAX and the IP ceiling.
    for (let i = 0; i < 50; i++) {
      const res = await a.request('/api/protected', {
        headers: { 'cf-connecting-ip': ip, Cookie: 'lh_admin_session=stable-token' },
      }, env);
      expect(res.status).toBe(200);
    }
  });
});


describe('public image rate limiting', () => {
  test('GET and HEAD /images/* bypass the API rate limiter', async () => {
    const a = app();

    for (const [method, ip] of [
      ['GET', '203.0.113.80'],
      ['HEAD', '203.0.113.81'],
    ] as const) {
      for (let i = 0; i < 101; i++) {
        const res = await a.request('/images/example.jpg', {
          method,
          headers: { 'cf-connecting-ip': ip },
        }, env);
        expect(res.status).toBe(200);
        expect(res.headers.get('X-RateLimit-Remaining')).toBeNull();
      }
    }
  });

  test('image upload and delete APIs remain rate limited', async () => {
    const a = app();

    for (const [method, path, ip] of [
      ['POST', '/api/images', '198.51.100.80'],
      ['DELETE', '/api/images/example.jpg', '198.51.100.81'],
    ] as const) {
      let lastStatus = 0;
      for (let i = 0; i < 101; i++) {
        const res = await a.request(path, {
          method,
          headers: { 'cf-connecting-ip': ip },
        }, env);
        lastStatus = res.status;
      }
      expect(lastStatus).toBe(429);
    }
  });
  test('legacy authenticated /images/incoming-* stays rate limited (also when percent-encoded)', async () => {
    const a = app();

    for (const [path, ip] of [
      ['/images/incoming-abc.jpg', '198.51.100.90'],
      ['/images/%69ncoming-abc.jpg', '198.51.100.91'],
    ] as const) {
      let lastStatus = 0;
      for (let i = 0; i < 101; i++) {
        const res = await a.request(path, { headers: { 'cf-connecting-ip': ip } }, env);
        lastStatus = res.status;
      }
      expect(lastStatus).toBe(429);
    }
  });
});

describe('pruning keeps each bucket for its own window', () => {
  const HOUR = 3_600_000;
  afterEach(() => vi.useRealTimers());

  test('an unrelated 1-minute request does not reset an exhausted 1-hour limit', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    const key = 'magic-email:https://worker.example:prune-regression';
    for (let i = 0; i < 5; i++) expect(checkNamedBurst(key, 5, HOUR)).toBe(true);
    expect(checkNamedBurst(key, 5, HOUR)).toBe(false);

    // Two minutes later any request through the global 1-minute limiter runs
    // the periodic prune. It must not drop the hour bucket's timestamps.
    vi.setSystemTime(start + 2 * 60_000);
    const res = await app().request('/api/protected', { headers: { 'cf-connecting-ip': '192.0.2.10' } }, env);
    expect(res.status).toBe(200);
    expect(checkNamedBurst(key, 5, HOUR)).toBe(false);

    // The limit still expires once its own hour has passed.
    vi.setSystemTime(start + HOUR + 60_000);
    expect(checkNamedBurst(key, 5, HOUR)).toBe(true);
  });

  test('the 1-minute limit still expires after its own window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    const ip = '192.0.2.20';
    let status = 0;
    for (let i = 0; i < 101; i++) {
      status = (await app().request('/api/protected', { headers: { 'cf-connecting-ip': ip } }, env)).status;
    }
    expect(status).toBe(429);

    vi.setSystemTime(start + 2 * 60_000);
    const res = await app().request('/api/protected', { headers: { 'cf-connecting-ip': ip } }, env);
    expect(res.status).toBe(200);
  });
});
