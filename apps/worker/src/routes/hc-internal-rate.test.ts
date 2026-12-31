import { beforeEach, describe, expect, test, vi } from 'vitest';
import { Hono } from 'hono';
import { authMiddleware } from '../middleware/auth.js';
import { HC_INTERNAL_REJECT_MAX, isHcInternalRequest, rateLimitMiddleware } from '../middleware/rate-limit.js';
import { schedulerNudgeMiddleware } from '../middleware/scheduler-nudge.js';
import { hcInternal } from './hc-internal.js';
import { signHcInternal } from '../lib/hc-internal-signature.js';
import { resetHcFenceMemoForTest } from '../lib/hc-fence.js';
import type { Env } from '../index.js';

/**
 * 管理側だけが呼ぶ口（/internal/hc/*）と回数の制限。
 *
 * 落ちていた条件: 同じ送信元から、同じ1分に認証なしの要求が100回来ると、共通の制限がその送信元の要求を
 * 全部 429 にする。管理側の要求は Authorization を持たないので同じ枠に入り、正しい署名でも断られていた
 * （受け付けを止めた直後に「休ませてよいか」が 429、続く「再開」も 429 で、期限が切れるまで 503 が続いた）。
 */
const probe = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('../durable-objects/scheduler-probe.js', () => ({ probeQuiescence: probe.fn }));
vi.mock('@line-crm/db', () => ({ getStaffByApiKey: vi.fn(async () => null) }));

const SECRET = 'control-plane-secret-0123456789abcdef';
const UNAUTHENTICATED_MAX = 100; // rate-limit.ts の、認証なしの要求の上限（送信元ごと・1分）

function env(): Env['Bindings'] {
  let fence: number | null = null;
  const stub = { armedAlarmAt: async () => 1_900_000_060_000, hcFenceUntil: async () => fence, setHcFence: async (v: number | null) => { fence = v; } };
  return {
    DB: {} as D1Database, IMAGES: {} as R2Bucket, ASSETS: {} as Fetcher,
    TENANT_SCHEDULER: { idFromName: () => 'id', get: () => stub } as unknown as Env['Bindings']['TENANT_SCHEDULER'],
    LINE_CHANNEL_SECRET: 'secret', LINE_CHANNEL_ACCESS_TOKEN: 'line-token', API_KEY: 'env-key',
    LIFF_URL: 'https://liff.example.test', LINE_CHANNEL_ID: 'line-channel',
    LINE_LOGIN_CHANNEL_ID: 'login-channel', LINE_LOGIN_CHANNEL_SECRET: 'login-secret',
    WORKER_URL: 'https://worker.example.test', ADMIN_SSO_SECRET: SECRET,
  };
}

/** 本番と同じ並び: 回数の制限 → 認証 → 口。 */
function app() {
  const a = new Hono<Env>();
  a.use('*', rateLimitMiddleware);
  a.use('*', authMiddleware);
  a.route('/', hcInternal);
  a.get('/api/health', (c) => c.json({ ok: true }));
  return a;
}

async function signed(method: string, path: string, ip: string, secret = SECRET): Promise<RequestInit> {
  const ts = Date.now();
  return {
    method,
    headers: {
      'cf-connecting-ip': ip, 'X-HC-Timestamp': String(ts), 'X-HC-Signature': await signHcInternal(secret, ts, method, path),
      ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(method === 'POST' ? { body: JSON.stringify({ seconds: 180 }) } : {}),
  };
}

beforeEach(() => {
  probe.fn.mockReset();
  probe.fn.mockResolvedValue({ pendingNow: false, nextDueAt: null });
  resetHcFenceMemoForTest();
});

describe('/internal/hc/* と回数の制限', () => {
  test('同じ1分にほかの要求が上限まで来ていても、正しい署名の「止める・聞く・再開する」は断られない', async () => {
    const a = app(), e = env(), ip = '203.0.113.10';
    // 同じ送信元から、認証なしの要求が上限まで来る（共通の枠を使い切る）。
    for (let i = 0; i < UNAUTHENTICATED_MAX; i++) {
      expect((await a.request('/api/health', { headers: { 'cf-connecting-ip': ip } }, e)).status).toBe(200);
    }
    // 共通の枠は使い切った: 同じ送信元の次の要求は 429。
    expect((await a.request('/api/health', { headers: { 'cf-connecting-ip': ip } }, e)).status).toBe(429);
    // 管理側の、正しい署名の要求は通る。何回でも。
    for (let round = 0; round < 3; round++) {
      expect((await a.request('/internal/hc/fence', await signed('POST', '/internal/hc/fence', ip), e)).status).toBe(200);
      expect((await a.request('/internal/hc/quiesce', await signed('GET', '/internal/hc/quiesce', ip), e)).status).toBe(200);
      expect((await a.request('/internal/hc/fence', await signed('DELETE', '/internal/hc/fence', ip), e)).status).toBe(200);
    }
    // 共通の枠は、ほかの要求に対しては使い切ったまま（制限はゆるんでいない）。
    expect((await a.request('/api/health', { headers: { 'cf-connecting-ip': ip } }, e)).status).toBe(429);
  });

  test('署名の合わない要求は数えて断る。上限を過ぎた送信元には 429（Retry-After つき）。正しい署名の要求はその後も通る', async () => {
    const a = app(), e = env(), ip = '203.0.113.20';
    for (let i = 0; i < HC_INTERNAL_REJECT_MAX; i++) {
      // 署名なし・違う鍵の署名を混ぜる。どちらも 401 で、どちらも数える。
      const init = i % 2 ? await signed('GET', '/internal/hc/quiesce', ip, 'another-secret-0123456789abcdef-xyz') : { headers: { 'cf-connecting-ip': ip } };
      expect((await a.request('/internal/hc/quiesce', init, e)).status).toBe(401);
    }
    const over = await a.request('/internal/hc/quiesce', { headers: { 'cf-connecting-ip': ip } }, e);
    expect(over.status).toBe(429);
    expect(Number(over.headers.get('Retry-After'))).toBeGreaterThan(0);
    // 止める・再開する口も、同じ数で断る（口ごとに別の枠ではない）。
    expect((await a.request('/internal/hc/fence', { method: 'DELETE', headers: { 'cf-connecting-ip': ip } }, e)).status).toBe(429);
    expect((await a.request('/internal/hc/fence', await signed('POST', '/internal/hc/fence', ip, 'another-secret-0123456789abcdef-xyz'), e)).status).toBe(429);
    expect(probe.fn).not.toHaveBeenCalled();
    // 同じ送信元でも、正しい署名なら通る。
    expect((await a.request('/internal/hc/quiesce', await signed('GET', '/internal/hc/quiesce', ip), e)).status).toBe(200);
    expect((await a.request('/internal/hc/fence', await signed('DELETE', '/internal/hc/fence', ip), e)).status).toBe(200);
    // 別の送信元は、まだ数えられていない。
    expect((await a.request('/internal/hc/quiesce', { headers: { 'cf-connecting-ip': '203.0.113.21' } }, e)).status).toBe(401);
  });

  test('秘密の無い環境（口が無い）でも、断った分は数える（404 が上限を過ぎたら 429）', async () => {
    const a = app(), e = { ...env(), ADMIN_SSO_SECRET: undefined } as unknown as Env['Bindings'], ip = '203.0.113.30';
    for (let i = 0; i < HC_INTERNAL_REJECT_MAX; i++) {
      expect((await a.request('/internal/hc/quiesce', { headers: { 'cf-connecting-ip': ip } }, e)).status).toBe(404);
    }
    expect((await a.request('/internal/hc/quiesce', { headers: { 'cf-connecting-ip': ip } }, e)).status).toBe(429);
  });

  test('断った要求では、スケジューラを起こさない（本番と同じ並び: 回数の制限 → 認証 → 起こす処理 → 口）', async () => {
    const nudge = vi.fn(async () => {});
    const e = env();
    const ns = e.TENANT_SCHEDULER as unknown as { get: () => Record<string, unknown> };
    const stub = { ...ns.get(), nudge };
    ns.get = () => stub;
    const a = new Hono<Env>();
    a.use('*', rateLimitMiddleware);
    a.use('*', authMiddleware);
    a.use('*', schedulerNudgeMiddleware);
    a.route('/', hcInternal);
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
    const send = (path: string, init: RequestInit) => a.fetch(new Request(`https://worker.example.test${path}`, init), e, ctx);
    const ip = '203.0.113.50';
    const statuses = new Map<number, number>();
    for (let i = 0; i < HC_INTERNAL_REJECT_MAX + 20; i++) {
      const res = await send('/internal/hc/fence', { method: i % 2 ? 'POST' : 'DELETE', headers: { 'cf-connecting-ip': ip } });
      statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
    }
    await Promise.all(pending);
    expect(Object.fromEntries(statuses)).toEqual({ 401: HC_INTERNAL_REJECT_MAX, 429: 20 });
    expect(nudge).not.toHaveBeenCalled();
    // 正しい署名で通った要求の後は、これまでどおり起こす。
    expect((await send('/internal/hc/fence', await signed('DELETE', '/internal/hc/fence', ip))).status).toBe(200);
    await Promise.all(pending);
    expect(nudge).toHaveBeenCalledTimes(1);
  });

  test('共通の制限から外すのは、この口が持つ道と方法の組だけ', () => {
    expect(isHcInternalRequest('GET', '/internal/hc/quiesce')).toBe(true);
    expect(isHcInternalRequest('POST', '/internal/hc/fence')).toBe(true);
    expect(isHcInternalRequest('DELETE', '/internal/hc/fence')).toBe(true);
    for (const [method, path] of [['POST', '/internal/hc/quiesce'], ['GET', '/internal/hc/fence'], ['PUT', '/internal/hc/fence'], ['GET', '/internal/hc/quiesce/'],
      ['GET', '/internal/hc/other'], ['GET', '/internal/hc'], ['GET', '/api/internal/hc/quiesce']] as const) {
      expect(isHcInternalRequest(method, path)).toBe(false);
    }
  });

  test('この口の道でも、持っていない方法の要求は共通の制限で数える', async () => {
    const a = app(), e = env(), ip = '203.0.113.40';
    for (let i = 0; i < UNAUTHENTICATED_MAX; i++) await a.request('/internal/hc/fence', { method: 'PUT', headers: { 'cf-connecting-ip': ip } }, e);
    expect((await a.request('/internal/hc/fence', { method: 'PUT', headers: { 'cf-connecting-ip': ip } }, e)).status).toBe(429);
  });
});
