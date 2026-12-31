import { describe, expect, test, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../index.js';
import { schedulerNudgeMiddleware } from './scheduler-nudge.js';

// 本物の共通処理を Hono に載せ、/t/:linkId には GET だけを登録する（本番の計測リンクと同じ）。
// HEAD でも GET の処理（クリック記録・シナリオ登録）が動くので、引き戻しも起きることを確かめる。
function setup() {
  const nudge = vi.fn(async () => {});
  const ns = { idFromName: vi.fn(() => 'id'), get: vi.fn(() => ({ nudge })) };
  const handled: string[] = [];
  const app = new Hono<Env>();
  app.use('*', schedulerNudgeMiddleware);
  app.get('/t/:linkId', (c) => { handled.push(`${c.req.method} ${c.req.path}`); return c.redirect('https://example.com/', 302); });
  // 管理側だけが呼ぶ口の代わり: ヘッダで答えの番号を決める。
  app.all('/internal/hc/fence', (c) => c.json({}, Number(c.req.header('x-answer') ?? 200) as 200));
  app.post('/api/broadcasts', (c) => c.json({}, Number(c.req.header('x-answer') ?? 200) as 200));
  app.get('/api/broadcasts', (c) => { handled.push(`${c.req.method} ${c.req.path}`); return c.json({ ok: true }); });
  async function request(method: string, path: string, answer?: number) {
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
    const res = await app.fetch(new Request(`https://worker.example.com${path}`, { method, headers: answer ? { 'x-answer': String(answer) } : {} }),
      { TENANT_SCHEDULER: ns } as unknown as Env['Bindings'], ctx);
    await Promise.all(pending);
    return res;
  }
  return { request, nudge, handled };
}

describe('schedulerNudgeMiddleware', () => {
  test('HEAD /t/:linkId?f=… は GET の処理が動き（シナリオ登録が起き得る）、スケジューラを起こす', async () => {
    const s = setup();
    const res = await s.request('HEAD', '/t/abc1234?f=friend-1');
    expect(res.status).toBe(302);
    expect(s.handled).toEqual(['HEAD /t/abc1234']);
    expect(s.nudge).toHaveBeenCalledTimes(1);
  });

  test('GET /t/ も起こす。読み取りだけの GET・HEAD は起こさない', async () => {
    const s = setup();
    await s.request('GET', '/t/abc1234');
    expect(s.nudge).toHaveBeenCalledTimes(1);
    await s.request('GET', '/api/broadcasts');
    await s.request('HEAD', '/api/broadcasts');
    expect(s.nudge).toHaveBeenCalledTimes(1);
  });

  test('管理側だけが呼ぶ口が断った要求（401・404・429）では起こさない。通った要求の後は起こす', async () => {
    const s = setup();
    for (const answer of [401, 404, 429]) {
      for (const method of ['POST', 'DELETE']) expect((await s.request(method, '/internal/hc/fence', answer)).status).toBe(answer);
    }
    expect(s.nudge).not.toHaveBeenCalled();
    await s.request('POST', '/internal/hc/fence');
    await s.request('DELETE', '/internal/hc/fence');
    expect(s.nudge).toHaveBeenCalledTimes(2);
    // 保存した後に失敗を返すことのある答えは、これまでどおり起こす。
    await s.request('DELETE', '/internal/hc/fence', 500);
    expect(s.nudge).toHaveBeenCalledTimes(3);
  });

  test('ほかの道は、これまでどおり答えの番号を見ない', async () => {
    const s = setup();
    await s.request('POST', '/api/broadcasts', 401);
    await s.request('POST', '/api/broadcasts', 429);
    expect(s.nudge).toHaveBeenCalledTimes(2);
  });
});
