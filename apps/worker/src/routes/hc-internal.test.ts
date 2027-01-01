import { beforeEach, describe, expect, test, vi } from 'vitest';
import { Hono } from 'hono';
import { authMiddleware } from '../middleware/auth.js';
import { hcInternal, QUIESCE_HORIZON_MS } from './hc-internal.js';
import { HC_INTERNAL_MAX_SKEW_MS, signHcInternal } from '../lib/hc-internal-signature.js';
import type { Env } from '../index.js';

const probe = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('../durable-objects/scheduler-probe.js', () => ({ probeQuiescence: probe.fn }));
vi.mock('@line-crm/db', () => ({ getStaffByApiKey: vi.fn(async () => null) }));

const SECRET = 'control-plane-secret-0123456789abcdef';
const PATH = '/internal/hc/quiesce';

function scheduler(alarmAt: number | null | Error) {
  const calls: string[] = [];
  const ns = {
    idFromName: (name: string) => { calls.push(`id:${name}`); return 'id'; },
    get: () => ({ armedAlarmAt: async () => { calls.push('armedAlarmAt'); if (alarmAt instanceof Error) throw alarmAt; return alarmAt; } }),
  };
  return { ns: ns as unknown as Env['Bindings']['TENANT_SCHEDULER'], calls };
}

function env(over: Partial<Env['Bindings']> = {}): Env['Bindings'] {
  return {
    DB: { marker: 'db' } as unknown as D1Database, IMAGES: {} as R2Bucket, ASSETS: {} as Fetcher,
    TENANT_SCHEDULER: scheduler(1_900_000_060_000).ns,
    LINE_CHANNEL_SECRET: 'secret', LINE_CHANNEL_ACCESS_TOKEN: 'line-token', API_KEY: 'env-key',
    LIFF_URL: 'https://liff.example.test', LINE_CHANNEL_ID: 'line-channel',
    LINE_LOGIN_CHANNEL_ID: 'login-channel', LINE_LOGIN_CHANNEL_SECRET: 'login-secret',
    WORKER_URL: 'https://worker.example.test', ADMIN_SSO_SECRET: SECRET, ...over,
  };
}

function app() {
  const a = new Hono<Env>();
  a.use('*', authMiddleware);
  a.route('/', hcInternal);
  return a;
}

async function signed(over: { secret?: string; ts?: number; method?: string; path?: string; signedPath?: string } = {}) {
  const ts = over.ts ?? Date.now();
  const method = over.method ?? 'GET';
  const path = over.path ?? PATH;
  return {
    method,
    headers: { 'X-HC-Timestamp': String(ts), 'X-HC-Signature': await signHcInternal(over.secret ?? SECRET, ts, method, over.signedPath ?? path) },
  };
}

beforeEach(() => {
  probe.fn.mockReset();
  probe.fn.mockResolvedValue({ pendingNow: false, nextDueAt: 1_900_000_500_000 });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('GET /internal/hc/quiesce', () => {
  test('署名が合えば、時刻と真偽だけを返す（お客様のデータは返さない）', async () => {
    const before = Date.now();
    const res = await app().request(PATH, await signed(), env());
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = await res.json() as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['checkedAt', 'horizonAt', 'nextDueAt', 'pendingNow', 'probed', 'scheduler', 'version']);
    expect(body).toMatchObject({ version: 1, probed: true, pendingNow: false, nextDueAt: 1_900_000_500_000, scheduler: { armed: true, alarmAt: 1_900_000_060_000 } });
    expect(body.checkedAt as number).toBeGreaterThanOrEqual(before);
    expect((body.horizonAt as number) - (body.checkedAt as number)).toBe(QUIESCE_HORIZON_MS);
    // 休ませてよいかの照会を、horizonAt まで見て1回だけ流す。
    expect(probe.fn).toHaveBeenCalledTimes(1);
    expect(probe.fn.mock.calls[0]![2]).toBe(body.horizonAt);
  });

  test('署名なし・違う鍵・違う道の署名・古い時刻は 401。照会もスケジューラも触らない', async () => {
    const s = scheduler(1);
    const e = env({ TENANT_SCHEDULER: s.ns });
    const cases = [
      { method: 'GET' },
      await signed({ secret: 'another-secret-0123456789abcdef0123' }),
      await signed({ signedPath: '/internal/hc/other' }),
      await signed({ ts: Date.now() - HC_INTERNAL_MAX_SKEW_MS - 1000 }),
      await signed({ ts: Date.now() + HC_INTERNAL_MAX_SKEW_MS + 1000 }),
      { method: 'GET', headers: { 'X-HC-Timestamp': 'abc', 'X-HC-Signature': 'x'.repeat(44) } },
    ];
    for (const init of cases) {
      const res = await app().request(PATH, init, e);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ success: false, error: 'Unauthorized' });
    }
    expect(probe.fn).not.toHaveBeenCalled();
    expect(s.calls).toEqual([]);
  });

  test('管理側の秘密が無い環境（セルフホスト等）では、この口は無い（404）', async () => {
    for (const secret of [undefined, '', 'short']) {
      const res = await app().request(PATH, await signed(), env({ ADMIN_SSO_SECRET: secret }));
      expect(res.status).toBe(404);
    }
    expect(probe.fn).not.toHaveBeenCalled();
  });

  test('GET 以外は、署名があっても通らない', async () => {
    const res = await app().request(PATH, await signed({ method: 'POST' }), env());
    expect([401, 404]).toContain(res.status);
    expect(probe.fn).not.toHaveBeenCalled();
  });

  test('照会に失敗したら「溜まりがある」と答える（休ませない側に倒す）', async () => {
    probe.fn.mockRejectedValue(new Error('D1_ERROR: details that must not leak'));
    const res = await app().request(PATH, await signed(), env());
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('details');
    expect(JSON.parse(text)).toMatchObject({ probed: false, pendingNow: true, nextDueAt: null });
  });

  test('スケジューラに届かない・結び付けが無い環境は armed: false', async () => {
    const failing = await app().request(PATH, await signed(), env({ TENANT_SCHEDULER: scheduler(new Error('rpc failed')).ns }));
    expect((await failing.json() as { scheduler: unknown }).scheduler).toEqual({ armed: false, alarmAt: null });
    const none = await app().request(PATH, await signed(), env({ TENANT_SCHEDULER: undefined as unknown as Env['Bindings']['TENANT_SCHEDULER'] }));
    expect((await none.json() as { scheduler: unknown }).scheduler).toEqual({ armed: false, alarmAt: null });
  });

  test('固定の「scheduler」のオブジェクトに、アラームの確認を1回だけ頼む', async () => {
    const s = scheduler(1_900_000_060_000);
    await app().request(PATH, await signed(), env({ TENANT_SCHEDULER: s.ns }));
    expect(s.calls).toEqual(['id:scheduler', 'armedAlarmAt']);
  });
});
