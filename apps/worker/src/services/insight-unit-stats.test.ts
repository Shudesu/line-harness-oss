import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { Hono } from 'hono';
import { sqliteD1 } from '../test-support/sqlite-d1.js';
import { broadcasts } from '../routes/broadcasts.js';

const schema = readFileSync(new URL('../../../../packages/db/bootstrap.sql', import.meta.url), 'utf8');

// Shape of GET /v2/bot/insight/message/event/aggregation: totals are in `overview`,
// `messages` has one entry per bubble without any click count.
const unitResponse = {
  overview: { uniqueImpression: 40, uniqueClick: 30, uniqueMediaPlayed: 25 },
  messages: [
    { seq: 1, uniqueImpression: 38, uniqueMediaPlayed: 21 },
    { seq: 2, uniqueImpression: 35, uniqueMediaPlayed: null },
  ],
  clicks: [{ seq: 1, url: 'https://example.com/', click: 35, uniqueClick: 30 }],
};

let requested: URL[] = [];

beforeEach(() => {
  requested = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    requested.push(new URL(url));
    return new Response(JSON.stringify(unitResponse), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function setup(targetType: 'all' | 'tag' | 'multi-account-dedup') {
  const { db, sqlite } = sqliteD1();
  sqlite.exec(schema);
  sqlite.prepare(`INSERT INTO line_accounts(id,channel_id,name,channel_access_token,channel_secret)
    VALUES('account-a','channel-a','A','token-a','secret')`).run();
  sqlite.prepare(`INSERT INTO broadcasts(id,title,message_type,message_content,target_type,status,sent_at,
      success_count,line_account_id,account_ids,aggregation_unit,line_request_id)
    VALUES('send-a','Announcement','text','hello',?,'sent','2026-03-10T00:10:00.000+09:00',100,'account-a',?,?,?)`)
    .run(targetType, targetType === 'multi-account-dedup' ? '["account-a"]' : null,
      targetType === 'all' ? null : 'bcast_send_a', targetType === 'all' ? 'request-a' : null);
  sqlite.exec("INSERT INTO broadcast_insights(id,broadcast_id,status) VALUES('insight-a','send-a','pending')");
  const app = new Hono();
  app.route('/', broadcasts);
  const request = (path: string, method = 'GET') =>
    app.request(`/api/broadcasts/send-a/${path}`, { method }, { DB: db, LINE_CHANNEL_ACCESS_TOKEN: 'token-a' });
  const row = () => sqlite.prepare('SELECT unique_impression,unique_click,unique_media_played FROM broadcast_insights').get();
  return { db, sqlite, request, row };
}

const totals = { unique_impression: 40, unique_click: 30, unique_media_played: 25 };

describe.each(['tag', 'multi-account-dedup'] as const)('unit statistics for a %s broadcast', targetType => {
  test('the scheduled fetch stores the totals from overview', async () => {
    vi.setSystemTime(new Date('2026-03-13T12:00:00+09:00'));
    const s = setup(targetType);
    vi.resetModules();
    const { processInsightFetch } = await import('./insight-fetcher.js');
    const { LineClient } = await import('@line-crm/line-sdk');
    await processInsightFetch(s.db, new Map(), new LineClient('token-a'));
    expect(s.row()).toEqual(totals);
    s.sqlite.close();
  });

  test('the manual fetch stores the totals from overview', async () => {
    vi.setSystemTime(new Date('2026-03-13T12:00:00+09:00'));
    const s = setup(targetType);
    expect((await s.request('fetch-insight', 'POST')).status).toBe(200);
    expect(s.row()).toEqual(totals);
    s.sqlite.close();
  });

  test('per-account stats read the totals from overview', async () => {
    vi.setSystemTime(new Date('2026-03-13T12:00:00+09:00'));
    const s = setup(targetType);
    const body = await (await s.request('per-account-stats')).json() as { data: unknown[] };
    expect(body.data[0]).toMatchObject({ uniqueImpression: 40, uniqueClick: 30 });
    s.sqlite.close();
  });
});

describe.each(['all', 'tag', 'multi-account-dedup'] as const)('a manual fetch of a %s broadcast', targetType => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const saved = (s: ReturnType<typeof setup>) =>
    s.sqlite.prepare('SELECT status,unique_impression,unique_click FROM broadcast_insights').all();

  // getPendingInsights compares with SQLite's own clock, so these use the real time.
  function sentDaysAgo(days: number, savedRow = true) {
    vi.useRealTimers();
    const s = setup(targetType);
    const sentAt = new Date(Date.now() - days * DAY_MS + 9 * 60 * 60 * 1000).toISOString().replace('Z', '+09:00');
    s.sqlite.prepare('UPDATE broadcasts SET sent_at = ?').run(sentAt);
    if (!savedRow) s.sqlite.exec('DELETE FROM broadcast_insights');
    return s;
  }
  function lineHasNoFiguresYet() {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ overview: {}, messages: [] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })));
  }

  test('on day 1 leaves the broadcast to the scheduled fetch, which fills it in after day 3', async () => {
    const lineFetch = globalThis.fetch;
    lineHasNoFiguresYet();
    const s = sentDaysAgo(1);
    expect((await s.request('fetch-insight', 'POST')).status).toBe(200);
    expect(saved(s)).toEqual([{ status: 'pending', unique_impression: null, unique_click: null }]);

    const later = new Date(Date.now() - 3 * DAY_MS + 9 * 60 * 60 * 1000).toISOString().replace('Z', '+09:00');
    s.sqlite.prepare('UPDATE broadcasts SET sent_at = ?').run(later);
    vi.stubGlobal('fetch', lineFetch);
    vi.resetModules();
    const { processInsightFetch } = await import('./insight-fetcher.js');
    const { LineClient } = await import('@line-crm/line-sdk');
    await processInsightFetch(s.db, new Map(), new LineClient('token-a'));
    expect(saved(s)).toEqual([{ status: 'ready', unique_impression: 40, unique_click: 30 }]);
    s.sqlite.close();
  });

  test.each([
    [0, 'pending'],
    [2.9, 'pending'],
    [3.1, 'ready'],
    [30, 'ready'],
  ])('%s days after the send saves the figures as %s', async (days, status) => {
    for (const savedRow of [true, false]) {
      const s = sentDaysAgo(days, savedRow);
      expect((await s.request('fetch-insight', 'POST')).status).toBe(200);
      expect(saved(s)).toEqual([{ status, unique_impression: 40, unique_click: 30 }]);
      s.sqlite.close();
    }
  });
});

describe('unit statistics period', () => {
  test.each([
    // [now, from, to]
    ['2026-03-10T09:00:00+09:00', '20260303', '20260310'],
    ['2026-03-13T12:00:00+09:00', '20260303', '20260313'],
    ['2026-05-01T12:00:00+09:00', '20260303', '20260324'],
    // 23:30 UTC on the 12th is already the 13th in Japan.
    ['2026-03-12T23:30:00Z', '20260303', '20260313'],
  ])('fetched at %s asks for %s to %s', async (now, from, to) => {
    vi.setSystemTime(new Date(now));
    const s = setup('tag');
    await s.request('fetch-insight', 'POST');
    expect([requested[0].searchParams.get('from'), requested[0].searchParams.get('to')]).toEqual([from, to]);
    s.sqlite.close();
  });
});
