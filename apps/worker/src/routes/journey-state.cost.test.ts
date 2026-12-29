import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, URL } from 'node:url';
import { Hono } from 'hono';
import { sqliteD1 } from '../test-support/sqlite-d1.js';
import { authMiddleware } from '../middleware/auth.js';
import { journeyState } from './journey-state.js';
import type { Env } from '../index.js';

afterEach(() => { vi.restoreAllMocks(); });

// Runs the real handlers, records the SQL they issue, then measures that exact
// SQL on 1x/100x/1000x synthetic workspaces. VM instructions are not D1 rows.
it('reads a bounded amount per request at 1x/100x/1000x accounts, friends and tags', async () => {
  const schema = readFileSync(new URL('../../../../packages/db/bootstrap.sql', import.meta.url), 'utf8');
  const { db, sqlite } = sqliteD1();
  sqlite.exec(schema);
  sqlite.exec(`INSERT INTO line_accounts(id,channel_id,name,channel_access_token,channel_secret)
      VALUES('z','channel-z','Z','synthetic','synthetic');
    INSERT INTO friends(id,line_user_id,line_account_id) VALUES('z','line-z','z');`);
  const queries: { sql: string; params: unknown[] }[] = [];
  const recording = new Proxy(db, { get(target, key) {
    if (key !== 'prepare') return Reflect.get(target, key);
    return (sql: string) => {
      const query = { sql, params: [] as unknown[] };
      queries.push(query);
      const statement = target.prepare(sql);
      return new Proxy(statement, { get(s, name) {
        if (name === 'bind') return (...values: unknown[]) => { query.params = values; return s.bind(...values); };
        const member = Reflect.get(s, name);
        return typeof member === 'function' ? member.bind(s) : member;
      } });
    };
  } });
  const app = new Hono<Env>();
  app.use('*', authMiddleware);
  app.route('/', journeyState);
  // The owner key is checked without the journey statements; keep only those.
  const one = async (path: string, table: RegExp) => {
    queries.length = 0;
    const res = await app.request(path, { headers: { Authorization: 'Bearer synthetic-owner-key' } },
      { DB: recording, API_KEY: 'synthetic-owner-key' } as Env['Bindings']);
    expect(res.status, await res.clone().text()).toBe(200);
    const journey = queries.filter(q => table.test(q.sql));
    expect(journey).toHaveLength(1);
    return { ...journey[0]! };
  };
  // 20 tags is the largest request the route accepts.
  const tagQuery = Array.from({ length: 20 }, (_, i) => `&excludeTagId=t${i}`).join('');
  const measured = {
    accounts: await one('/api/journey/accounts', /\bline_accounts\b/),
    friend: await one(`/api/journey/friends/z?lineAccountId=z${tagQuery}`, /\bfriends\b/),
  };
  sqlite.close();

  const result = spawnSync('python3', [fileURLToPath(new URL('../../../../scripts/cost/journey-state-cost.py', import.meta.url))], {
    input: JSON.stringify({ schema, queries: measured }), encoding: 'utf8', timeout: 60_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report.scales.map((r: { scale: number }) => r.scale)).toEqual([1, 100, 1000]);
  console.info('journey-state-cost-report', JSON.stringify(report));
}, 90_000);
