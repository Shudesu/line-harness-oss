import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { broadcasts } from '../../../apps/worker/src/routes/broadcasts.js';
import { processInsightFetch } from '../../../apps/worker/src/services/insight-fetcher.js';
import { sqliteD1 } from '../../../apps/worker/src/test-support/sqlite-d1.js';

const schema = readFileSync(new URL('../bootstrap.sql', import.meta.url), 'utf8');
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

type Query = { sql: string; params: unknown[] };

// Real routes on a synthetic database, recording every line_accounts statement.
function setup() {
  const { db, sqlite } = sqliteD1();
  sqlite.exec(schema);
  sqlite.exec(`INSERT INTO line_accounts(id,channel_id,name,channel_access_token,channel_secret)
    VALUES('account-5','channel-5','A','synthetic','synthetic')`);
  const queries: Query[] = [];
  const recording = new Proxy(db, { get(target, key) {
    if (key !== 'prepare') return Reflect.get(target, key);
    return (sql: string) => {
      const statement = target.prepare(sql);
      if (!/\bline_accounts\b/.test(sql)) return statement;
      const query: Query = { sql, params: [] };
      const track = (inner: D1PreparedStatement): D1PreparedStatement => new Proxy(inner, { get(s, name) {
        if (name === 'bind') return (...values: unknown[]) => { query.params = values; return track(s.bind(...values)); };
        const member = Reflect.get(s, name);
        if (typeof member !== 'function') return member;
        return (...args: unknown[]) => { queries.push({ ...query }); return member.apply(s, args); };
      } });
      return track(statement);
    };
  } });
  const request = (path: string, body?: unknown) => broadcasts.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, { DB: recording, LINE_CHANNEL_ACCESS_TOKEN: 'synthetic-default' });
  return { sqlite, recording, queries, request };
}

function sentBroadcast(sqlite: ReturnType<typeof setup>['sqlite'], id: string, accountId: string | null) {
  sqlite.prepare(`INSERT INTO broadcasts(id,title,message_type,message_content,target_type,status,sent_at,line_account_id,line_request_id)
    VALUES(?,'Announcement','text','hello','all','sent','2026-01-01T12:00:00',?,'accepted')`).run(id, accountId);
}

describe('broadcast sender account reads', () => {
  it('reads at most one account row per request at 1x/100x/1000x accounts', async () => {
    const s = setup();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ overview: { delivered: 1 } })));
    const measured: Query[] = [];
    // Each real request must issue exactly one line_accounts statement.
    const one = async (path: string, status: number, body?: unknown) => {
      s.queries.length = 0;
      const response = await s.request(path, body);
      expect(response.status, await response.clone().text()).toBe(status);
      expect(s.queries).toHaveLength(1);
      measured.push(s.queries[0]!);
    };

    // Broadcast creation with an explicit sender.
    await one('/api/broadcasts', 201, {
      title: 'Announcement', messageType: 'text', messageContent: 'hello',
      targetType: 'all', lineAccountId: 'account-5',
    });
    // Manual insight retrieval with a recorded sender, then without one.
    sentBroadcast(s.sqlite, 'bound', 'account-5');
    await one('/api/broadcasts/bound/fetch-insight', 200);
    sentBroadcast(s.sqlite, 'unbound', null);
    await one('/api/broadcasts/unbound/fetch-insight', 400);

    // Cron: any number of unbound pending insights share one existence check.
    for (const id of ['cron-1', 'cron-2', 'cron-3']) {
      sentBroadcast(s.sqlite, id, null);
      s.sqlite.prepare("INSERT INTO broadcast_insights(id,broadcast_id,status) VALUES(?,?,'pending')").run(id, id);
    }
    s.sqlite.prepare("DELETE FROM broadcast_insights WHERE broadcast_id NOT LIKE 'cron-%'").run();
    s.queries.length = 0;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await processInsightFetch(s.recording, new Map(), {} as LineClient);
    expect(s.queries).toHaveLength(1);
    measured.push(s.queries[0]!);

    const result = spawnSync('python3', [fileURLToPath(new URL('./helpers/broadcast-account-cost-probe.py', import.meta.url))], {
      input: JSON.stringify({ schema, queries: measured }), encoding: 'utf8', timeout: 30000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.scales.map((r: { scale: number }) => r.scale)).toEqual([1, 100, 1000]);
    console.info('broadcast-account-cost-report', JSON.stringify(report));
    s.sqlite.close();
  });
});
