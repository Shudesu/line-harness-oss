import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Hono } from 'hono';
import { authMiddleware } from '../middleware/auth.js';
import { hcInternal } from './hc-internal.js';
import { signHcInternal } from '../lib/hc-internal-signature.js';
import {
  HC_FENCE_BACKGROUND_MS, HC_FENCE_CACHE_MS, HC_FENCE_DEFAULT_MS, HC_FENCE_MIN_MS, HC_FENCE_KEY, HC_FENCE_MARK_HEADER, HC_FENCE_MAX_MS, HC_FENCE_SETTLE_MS,
  hcFenceMiddleware, resetHcFenceMemoForTest,
} from '../lib/hc-fence.js';
import type { Env } from '../index.js';

vi.mock('../durable-objects/scheduler-probe.js', () => ({ probeQuiescence: vi.fn(async () => ({ pendingNow: false, nextDueAt: null })) }));
vi.mock('@line-crm/db', () => ({ getStaffByApiKey: vi.fn(async () => null) }));

const SECRET = 'control-plane-secret-0123456789abcdef';
const PATH = '/internal/hc/fence';

/** 定期ジョブ用の Durable Object の代わり。止めている期限を1つ持つ（本物と同じく、期限を過ぎたら null）。 */
function scheduler() {
  const state = {
    until: null as number | null, reads: 0, failing: false,
    /**
     * 置き換えの途中: 常駐処理だけが、管理側の預かり用のプログラムのクラスで動いている。このクラスには呼び出し口
     * （hcFenceUntil / setHcFence）が無く、代わりに fetch の口が同じ保存領域を読み書きする。
     * 'deaf' は、その口も無い（何にでも 503 と印で答えるだけの）預かり用のプログラム。
     */
    placeholder: false as boolean | 'deaf',
    /** 預かり用の口が、印を付けずに答える（預かり用のプログラムの答えではない）。 */
    unmarked: false,
    fetches: 0,
  };
  const current = () => (state.until !== null && state.until > Date.now() ? state.until : null);
  const noMethod = () => { throw new TypeError('The RPC receiver does not implement the method.'); };
  const stub = {
    armedAlarmAt: async () => 1_900_000_060_000,
    hcFenceUntil: async () => { state.reads++; if (state.failing) throw new Error('rpc failed'); if (state.placeholder) noMethod(); return current(); },
    setHcFence: async (until: number | null) => { if (state.failing) throw new Error('rpc failed'); if (state.placeholder) noMethod(); state.until = until; },
    fetch: async (url: string, init?: RequestInit) => {
      state.fetches++;
      const busy = () => new Response('', { status: 503, headers: { 'X-HC-Escrow': '1' } });
      if (state.failing) throw new Error('fetch failed');
      if (!state.placeholder) throw new TypeError('Handler does not export a fetch() function.');
      if (state.placeholder === 'deaf' || new URL(url).pathname !== '/__hc/fence') return busy();
      if (init?.method === 'PUT') state.until = Number(init.body) > 0 ? Number(init.body) : null;
      return Response.json({ fencedUntil: current() }, { headers: state.unmarked ? {} : { 'X-HC-Escrow': '1' } });
    },
  };
  const ns = { idFromName: () => 'id', get: () => stub };
  return { ns: ns as unknown as Env['Bindings']['TENANT_SCHEDULER'], state };
}

function env(ns: Env['Bindings']['TENANT_SCHEDULER'], over: Partial<Env['Bindings']> = {}): Env['Bindings'] {
  return {
    DB: {} as D1Database, IMAGES: {} as R2Bucket, ASSETS: {} as Fetcher, TENANT_SCHEDULER: ns,
    LINE_CHANNEL_SECRET: 'secret', LINE_CHANNEL_ACCESS_TOKEN: 'line-token', API_KEY: 'env-key',
    LIFF_URL: 'https://liff.example.test', LINE_CHANNEL_ID: 'line-channel',
    LINE_LOGIN_CHANNEL_ID: 'login-channel', LINE_LOGIN_CHANNEL_SECRET: 'login-secret',
    WORKER_URL: 'https://worker.example.test', ADMIN_SSO_SECRET: SECRET, ...over,
  };
}

/** 本物と同じ並び: 止めているかを最初に見る → 認証 → 口と、受け付けたことが分かる道。 */
function app() {
  const handled: string[] = [];
  const a = new Hono<Env>();
  a.use('*', hcFenceMiddleware);
  a.use('*', authMiddleware);
  a.route('/', hcInternal);
  a.post('/webhook', (c) => { handled.push('webhook'); return c.json({ ok: true }); });
  a.get('/t/abc', (c) => { handled.push('link'); return c.text('ok'); });
  return { a, handled };
}

async function signed(method: string, body?: unknown, over: { secret?: string; path?: string } = {}) {
  const ts = Date.now();
  return {
    method,
    headers: {
      'Content-Type': 'application/json', 'X-HC-Timestamp': String(ts),
      'X-HC-Signature': await signHcInternal(over.secret ?? SECRET, ts, method, over.path ?? PATH),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
}

beforeEach(() => {
  resetHcFenceMemoForTest();
  vi.useFakeTimers();
  vi.setSystemTime(1_900_000_000_000);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('受け付けを止める口（/internal/hc/fence）', () => {
  test('止めると、管理側の口以外の要求すべてに 503 と印を返し、何も処理しない。解くと元どおり', async () => {
    const s = scheduler();
    const { a, handled } = app();
    const e = env(s.ns);
    expect((await a.request('/webhook', { method: 'POST' }, e)).status).toBe(200);

    const res = await a.request(PATH, await signed('POST', { seconds: 120 }), e);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: 1, checkedAt: 1_900_000_000_000, fencedUntil: 1_900_000_120_000, settleMs: HC_FENCE_SETTLE_MS });
    expect(s.state.until).toBe(1_900_000_120_000);

    for (const [path, method] of [['/webhook', 'POST'], ['/t/abc', 'GET'], ['/api/friends', 'GET']] as const) {
      const fenced = await a.request(path, { method }, e);
      expect(fenced.status).toBe(503);
      expect(fenced.headers.get(HC_FENCE_MARK_HEADER)).toBe('fenced');
      expect(fenced.headers.get('Retry-After')).toBe('5');
      expect(await fenced.text()).toBe('');
    }
    expect(handled).toEqual(['webhook']);
    // 止めている間も、管理側の口は答える（聞く・解く）。
    expect((await a.request('/internal/hc/quiesce', await signed('GET', undefined, { path: '/internal/hc/quiesce' }), e)).status).toBe(200);

    const lifted = await a.request(PATH, await signed('DELETE'), e);
    expect(await lifted.json()).toEqual({ version: 1, checkedAt: 1_900_000_000_000, fencedUntil: null });
    expect((await a.request('/webhook', { method: 'POST' }, e)).status).toBe(200);
    expect(handled).toEqual(['webhook', 'webhook']);
  });

  test('期限が来たら、誰も何もしなくても受け付けを再開する', async () => {
    const s = scheduler();
    const { a } = app();
    const e = env(s.ns);
    await a.request(PATH, await signed('POST', { seconds: 60 }), e);
    vi.setSystemTime(1_900_000_059_000);
    expect((await a.request('/webhook', { method: 'POST' }, e)).status).toBe(503);
    vi.setSystemTime(1_900_000_060_000);
    expect((await a.request('/webhook', { method: 'POST' }, e)).status).toBe(200);
  });

  test('止まっているかの確認は、実行単位ごとに HC_FENCE_CACHE_MS に1回だけ。別の実行単位が止めた分は、その時間のうちに効く', async () => {
    const s = scheduler();
    const { a } = app();
    const e = env(s.ns);
    for (let i = 0; i < 5; i++) await a.request('/webhook', { method: 'POST' }, e);
    expect(s.state.reads).toBe(1);
    // 別の実行単位が止めた（この実行単位の覚え書きは古いまま）。
    s.state.until = Date.now() + 300_000;
    vi.setSystemTime(Date.now() + HC_FENCE_CACHE_MS - 1);
    expect((await a.request('/webhook', { method: 'POST' }, e)).status).toBe(200);
    vi.setSystemTime(Date.now() + 1);
    expect((await a.request('/webhook', { method: 'POST' }, e)).status).toBe(503);
    expect(s.state.reads).toBe(2);
    // 管理側に伝える待ち時間は、覚え書きの時間に、最後に受け付けた要求が後ろの書き込みを終える分（およそ30秒）を足したより長い。
    expect(HC_FENCE_BACKGROUND_MS).toBeGreaterThanOrEqual(30_000);
    expect(HC_FENCE_SETTLE_MS).toBeGreaterThan(HC_FENCE_CACHE_MS + HC_FENCE_BACKGROUND_MS);
  });

  test('確認に失敗したら、受け付ける側に倒す（止めたままにしない）', async () => {
    const s = scheduler();
    s.state.until = Date.now() + 300_000;
    s.state.failing = true;
    const { a } = app();
    expect((await a.request('/webhook', { method: 'POST' }, env(s.ns))).status).toBe(200);
  });

  test('覚え書きが切れた瞬間に同時に来た要求は、確認を1回にまとめる。止めた直後の値を、読みかけの古い値で上書きしない', async () => {
    const s = scheduler();
    const { a } = app();
    const e = env(s.ns);
    const burst = await Promise.all(Array.from({ length: 100 }, () => a.request('/webhook', { method: 'POST' }, e)));
    expect(burst.every(r => r.status === 200)).toBe(true);
    expect(s.state.reads).toBe(1);
    // 覚え書きが切れた後の束も1回。
    vi.setSystemTime(Date.now() + HC_FENCE_CACHE_MS);
    await Promise.all(Array.from({ length: 100 }, () => a.request('/webhook', { method: 'POST' }, e)));
    expect(s.state.reads).toBe(2);
    // 読んでいる最中に、この実行単位で止めた: 読みかけの「止めていない」で上書きせず、止めたままにする。
    vi.setSystemTime(Date.now() + HC_FENCE_CACHE_MS);
    const reading = a.request('/webhook', { method: 'POST' }, e);
    await a.request(PATH, await signed('POST', { seconds: 120 }), e);
    await reading;
    expect((await a.request('/webhook', { method: 'POST' }, e)).status).toBe(503);
  });

  test('長さは 60〜600 秒（省略時 300）。それ以外は 400 で、何も止めない。下限は、管理側が聞くまでの待ちより長い', async () => {
    const s = scheduler();
    const { a } = app();
    const e = env(s.ns);
    for (const seconds of [0, 29, 30, 50, 59, 601, 1.5, '300', null]) {
      expect((await a.request(PATH, await signed('POST', { seconds }), e)).status).toBe(400);
      expect(s.state.until).toBeNull();
    }
    const res = await a.request(PATH, await signed('POST', {}), e);
    expect((await res.json() as { fencedUntil: number }).fencedUntil).toBe(1_900_000_000_000 + HC_FENCE_DEFAULT_MS);
    expect(HC_FENCE_MIN_MS).toBe(60_000);
    expect(HC_FENCE_MIN_MS).toBeGreaterThan(HC_FENCE_SETTLE_MS);
    expect(HC_FENCE_MAX_MS).toBe(600_000);
    expect(HC_FENCE_KEY).toBe('hc:fenceUntil');
  });

  test('署名なし・違う鍵・違う方法の署名は 401。止めも解きもしない', async () => {
    const s = scheduler();
    const { a } = app();
    const e = env(s.ns);
    expect((await a.request(PATH, { method: 'POST', body: '{}' }, e)).status).toBe(401);
    expect((await a.request(PATH, await signed('POST', {}, { secret: 'another-secret-0123456789abcdef-xyz' }), e)).status).toBe(401);
    // DELETE 用の署名で POST はできない（方法も署名に入っている）。
    const forDelete = await signed('DELETE');
    expect((await a.request(PATH, { ...forDelete, method: 'POST', body: '{}' }, e)).status).toBe(401);
    expect(s.state.until).toBeNull();
    s.state.until = Date.now() + 60_000;
    expect((await a.request(PATH, { method: 'DELETE' }, e)).status).toBe(401);
    expect(s.state.until).not.toBeNull();
  });

  test('ADMIN_SSO_SECRET の無い環境（セルフホスト）には、口も確認も無い', async () => {
    const s = scheduler();
    s.state.until = Date.now() + 300_000;
    const { a } = app();
    const e = env(s.ns, { ADMIN_SSO_SECRET: undefined });
    expect((await a.request(PATH, await signed('POST', {}), e)).status).toBe(404);
    expect((await a.request(PATH, await signed('DELETE'), e)).status).toBe(404);
    expect((await a.request('/webhook', { method: 'POST' }, e)).status).toBe(200);
    expect(s.state.reads).toBe(0);
  });
});

describe('置き換えの途中（常駐処理だけが、預かり用のプログラムのクラスで動いている間）', () => {
  test('止めている期限を、預かり用の常駐処理の口から読む。止めたまま（受け付けを再開しない）', async () => {
    const s = scheduler();
    const { a, handled } = app();
    const e = env(s.ns);
    await a.request(PATH, await signed('POST', { seconds: 300 }), e);
    // 別の実行単位（覚え書きが無い）から見る。
    resetHcFenceMemoForTest();
    s.state.placeholder = true;
    const fenced = await a.request('/webhook', { method: 'POST' }, e);
    expect([fenced.status, fenced.headers.get(HC_FENCE_MARK_HEADER)]).toEqual([503, 'fenced']);
    expect(handled).toEqual([]);
    // 期限を過ぎれば、同じ口から「止めていない」と読める。
    vi.setSystemTime(Date.now() + 300_000);
    expect((await a.request('/webhook', { method: 'POST' }, e)).status).toBe(200);
  });

  test('再開の頼みが、預かり用の常駐処理の口から保存領域に届く。常駐処理が元のクラスに戻っても、止まったままにならない', async () => {
    const s = scheduler();
    const { a } = app();
    const e = env(s.ns);
    await a.request(PATH, await signed('POST', { seconds: 600 }), e);
    resetHcFenceMemoForTest();
    s.state.placeholder = true;
    const lifted = await a.request(PATH, await signed('DELETE'), e);
    expect(lifted.status).toBe(200);
    expect(await lifted.json()).toEqual({ version: 1, checkedAt: 1_900_000_000_000, fencedUntil: null });
    expect(s.state.until).toBeNull();
    s.state.placeholder = false;
    resetHcFenceMemoForTest();
    expect((await a.request('/webhook', { method: 'POST' }, e)).status).toBe(200);
  });

  test('止める頼み（延ばす頼み）も、同じ口から保存領域に届く', async () => {
    const s = scheduler();
    s.state.placeholder = true;
    const { a } = app();
    const res = await a.request(PATH, await signed('POST', { seconds: 380 }), env(s.ns));
    expect(res.status).toBe(200);
    expect(s.state.until).toBe(1_900_000_380_000);
  });

  test.each([['口を知らない預かり用のプログラム', 'deaf', false], ['印の無い答え', true, true]] as const)(
    '保存領域に届かなかった頼みは、成功で答えない（%s）。期限は残る', async (_name, placeholder, unmarked) => {
      const s = scheduler();
      const { a } = app();
      const e = env(s.ns);
      await a.request(PATH, await signed('POST', { seconds: 600 }), e);
      s.state.placeholder = placeholder;
      s.state.unmarked = unmarked;
      if (unmarked) {
        // 印の無い答えは信じない（書いた・消したことにしない）。この試験の代わりの常駐処理は書いてしまうので、期限は見ない。
        expect((await a.request(PATH, await signed('DELETE'), e)).status).toBe(503);
        return;
      }
      const lifted = await a.request(PATH, await signed('DELETE'), e);
      expect(lifted.status).toBe(503);
      expect(lifted.headers.get(HC_FENCE_MARK_HEADER)).toBeNull();
      expect(s.state.until).toBe(1_900_000_600_000);
      expect((await a.request(PATH, await signed('POST', { seconds: 60 }), e)).status).toBe(503);
      expect(s.state.until).toBe(1_900_000_600_000);
    });

  test('確認に失敗しても、この実行単位が「まだ先の期限」を知っていれば止めたまま。期限を過ぎたら受け付ける', async () => {
    const s = scheduler();
    const { a, handled } = app();
    const e = env(s.ns);
    await a.request(PATH, await signed('POST', { seconds: 120 }), e);
    s.state.failing = true;
    vi.setSystemTime(Date.now() + HC_FENCE_CACHE_MS + 1);
    expect((await a.request('/webhook', { method: 'POST' }, e)).status).toBe(503);
    // 失敗が続いても、確かめ直すのは HC_FENCE_CACHE_MS に1回。
    const tried = s.state.reads;
    expect((await a.request('/webhook', { method: 'POST' }, e)).status).toBe(503);
    expect(s.state.reads).toBe(tried);
    vi.setSystemTime(1_900_000_120_000);
    expect((await a.request('/webhook', { method: 'POST' }, e)).status).toBe(200);
    expect(handled).toEqual(['webhook']);
  });
});
