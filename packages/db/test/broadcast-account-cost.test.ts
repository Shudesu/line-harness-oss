import { LineClient } from '@line-crm/line-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { broadcasts } from '../../../apps/worker/src/routes/broadcasts.js';
import { processQueuedBroadcasts } from '../../../apps/worker/src/services/broadcast.js';
import { processInsightFetch } from '../../../apps/worker/src/services/insight-fetcher.js';
import { sqliteD1 } from '../../../apps/worker/src/test-support/sqlite-d1.js';

const schema = readFileSync(new URL('../bootstrap.sql', import.meta.url), 'utf8');
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

type Query = { sql: string; params: unknown[] };

// Real routes and scheduled jobs on a synthetic database with SQL recording.
function setup(trackSql = (sql: string) => /\bline_accounts\b/.test(sql)) {
  const { db, sqlite } = sqliteD1();
  sqlite.exec(schema);
  sqlite.exec(`INSERT INTO line_accounts(id,channel_id,name,channel_access_token,channel_secret)
    VALUES('account-5','channel-5','A','synthetic','synthetic')`);
  const queries: Query[] = [];
  const recording = new Proxy(db, { get(target, key) {
    if (key !== 'prepare') return Reflect.get(target, key);
    return (sql: string) => {
      const statement = target.prepare(sql);
      if (!trackSql(sql)) return statement;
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

  it.each([1, 100, 1000])('bounds scheduled rejection writes for %i pending insights', async count => {
    const s = setup(sql => /\bline_accounts\b|^\s*UPDATE\s+broadcast_insights\b/i.test(sql));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const insertInsight = s.sqlite.prepare(
        "INSERT INTO broadcast_insights(id,broadcast_id,status) VALUES(?,?,'pending')",
      );
      s.sqlite.transaction(() => {
        for (let index = 0; index < count; index++) {
          const id = `cron-${index}`;
          sentBroadcast(s.sqlite, id, null);
          insertInsight.run(id, id);
        }
      })();
      vi.resetModules();
      const { processInsightFetch: runScheduledFetch } = await import('../../../apps/worker/src/services/insight-fetcher.js');
      await runScheduledFetch(s.recording, new Map(), new LineClient('synthetic-default'));

      expect(fetchMock).not.toHaveBeenCalled();
      const lookups = s.queries.filter(query => /\bline_accounts\b/.test(query.sql));
      const updates = s.queries.filter(query => /^\s*UPDATE\s+broadcast_insights\b/i.test(query.sql));
      expect(lookups).toHaveLength(1);
      expect(updates).toHaveLength(count);
      for (const { sql, params } of updates) {
        expect(sql).toMatch(/^UPDATE broadcast_insights SET retry_count = \?, status = \? WHERE id = \?$/i);
        expect(params.slice(0, 2)).toEqual([1, 'pending']);
      }
      expect(new Set(updates.map(query => query.params[2])).size).toBe(count);
      expect(s.sqlite.prepare("SELECT COUNT(*) AS count FROM broadcast_insights WHERE retry_count = 1").get())
        .toEqual({ count });
    } finally {
      s.sqlite.close();
    }
  });

});

describe('queued broadcast claim', () => {
  it('claims once by primary key as unrelated history and saved progress each grow 1x/100x/1000x', async () => {
    const claims: Query[] = [];
    const historyPayloads: number[] = [];
    const fixedPayloads: number[] = [];
    const bytes = (value: unknown) => Buffer.byteLength(String(value ?? ''));
    // Scale one input at a time so that each one's effect is visible on its own.
    for (const [history, recipients] of [[1, 1], [100, 1], [1000, 1], [1, 100], [1, 1000]] as const) {
      const s = setup(sql => /^UPDATE broadcasts SET batch_offset = -1/.test(sql));
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ type: 'none', totalUsage: 0 })));
      // Unrelated history; only one row is queued.
      const insert = s.sqlite.prepare(`INSERT INTO broadcasts(id,title,message_type,message_content,target_type,status,sent_at)
        VALUES(?,'Old','text','hello','all','sent','2026-01-01T12:00:00')`);
      s.sqlite.transaction(() => { for (let i = 0; i < 10 * history; i++) insert.run(`old-${i}`); })();
      // The saved progress (resent by the claim) grows with the recipients already sent.
      const progress = JSON.stringify({ sentIdentKeys: Array.from({ length: 20 * recipients }, (_, i) => `solo:${i}`) });
      s.sqlite.prepare(`INSERT INTO broadcasts(id,title,message_type,message_content,target_type,status,account_ids,dedup_priority,dedup_progress,track_links)
        VALUES('queued','Queued','text','hello','multi-account-dedup','sending','["account-5"]','["account-5"]',?,0)`).run(progress);

      await processQueuedBroadcasts(s.recording, new LineClient('synthetic-default'));

      expect(s.queries).toHaveLength(1);
      // processQueuedBroadcasts swallows errors; only a claim that matched can finalize the row.
      expect(s.sqlite.prepare("SELECT status FROM broadcasts WHERE id='queued'").get()).toEqual({ status: 'sent' });
      const claim = s.queries[0]!;
      expect(claim.params).toContain(progress);
      claims.push(claim);
      const payload = claim.params.reduce<number>((sum, value) => sum + bytes(value), 0);
      if (recipients === 1) historyPayloads.push(payload);
      // Everything except one copy of the saved progress stays the same size.
      fixedPayloads.push(payload - bytes(progress));
      const plan = (sql: string) => (s.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...claim.params) as Array<{ detail: string }>)
        .map(row => row.detail).join(' ');
      expect(plan(claim.sql)).toMatch(/^SEARCH broadcasts USING INDEX \S+ \(id=\?\)/);
      // Negative control: losing the primary-key lookup is detected.
      expect(plan(claim.sql.replace('WHERE id = ?', 'WHERE +id = ?'))).not.toMatch(/\(id=\?\)/);
      s.sqlite.close();
    }
    expect(new Set(claims.map(claim => claim.sql)).size).toBe(1);
    expect(new Set(historyPayloads).size).toBe(1);
    expect(new Set(fixedPayloads).size).toBe(1);
  });
});
