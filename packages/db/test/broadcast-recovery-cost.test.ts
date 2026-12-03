import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { expireRequeuedBroadcasts, recoverStalledBroadcasts, type Broadcast } from '../src/broadcasts.js';

// #371: the stalled inline send recovery runs on every recovery cron tick, so it
// must not grow with the broadcast history or the message log.
const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach((s) => s.close()));
const schema = readFileSync(new URL('../bootstrap.sql', import.meta.url), 'utf8');

describe('recoverStalledBroadcasts inline recovery cost', () => {
  it.each([1, 100, 1000])('uses the status and broadcast_id indexes at %ix history, writing only the stalled row', async (scale) => {
    const sql = new Database(':memory:');
    opened.push(sql);
    sql.exec(schema);
    sql.pragma('foreign_keys = OFF');
    sql.transaction(() => {
      const broadcast = sql.prepare(
        "INSERT INTO broadcasts(id,title,message_type,message_content,target_type,status) VALUES(?,'t','text','x','all','sent')",
      );
      const log = sql.prepare(
        "INSERT INTO messages_log(id,friend_id,direction,message_type,content,broadcast_id) VALUES(?,'f','outgoing','text','x',?)",
      );
      for (let i = 0; i < 10 * scale; i++) {
        broadcast.run(`old-${i}`);
        log.run(`log-${i}`, `old-${i}`);
      }
    })();
    sql.prepare(
      `INSERT INTO broadcasts(id,title,message_type,message_content,target_type,status,scheduled_at,batch_lock_at)
       VALUES('stalled','t','text','x','all','sending',?, '2000-01-01T00:00:00.000')`,
    ).run(new Date().toISOString());

    const runs: { query: string; params: unknown[]; changes: number }[] = [];
    const db = {
      prepare(query: string) {
        let params: unknown[] = [];
        return {
          bind(...values: unknown[]) { params = values; return this; },
          async run() {
            const { changes } = sql.prepare(query).run(...params);
            runs.push({ query, params, changes });
            return { meta: { changes } };
          },
        };
      },
    } as unknown as D1Database;

    await recoverStalledBroadcasts(db);

    expect(runs).toHaveLength(4);
    expect(runs.map((r) => r.changes)).toEqual([0, 0, 0, 1]);
    const inline = runs[3]!;
    const plan = (sql.prepare(`EXPLAIN QUERY PLAN ${inline.query}`).all(...inline.params) as { detail: string }[])
      .map((r) => r.detail);
    expect(plan.some((d) => d.includes('idx_broadcasts_status'))).toBe(true);
    expect(plan.some((d) => d.includes('idx_messages_log_broadcast_id'))).toBe(true);
    expect(plan.some((d) => /SCAN (broadcasts|ml|messages_log)\b/.test(d))).toBe(false);
  });
});

describe('recoverStalledBroadcasts with a growing sending backlog', () => {
  // Unlike sent history, rows already in 'sending' are examined on every run
  // (status index). Pin that they are never written and the log is not scanned.
  it.each([1, 100, 1000])('writes only the stalled row among %i unrelated sending rows', async (count) => {
    const sql = new Database(':memory:');
    opened.push(sql);
    sql.exec(schema);
    const insert = sql.prepare(
      `INSERT INTO broadcasts(id,title,message_type,message_content,target_type,status,scheduled_at,batch_lock_at)
       VALUES(?,'t','text','x','all','sending',?,?)`,
    );
    sql.transaction(() => {
      // Unknown LINE outcome: the claim marker was cleared before the request.
      for (let i = 0; i < count; i++) insert.run(`unknown-${i}`, new Date().toISOString(), null);
    })();
    insert.run('stalled', new Date().toISOString(), '2000-01-01T00:00:00.000');

    const runs: { query: string; params: unknown[]; changes: number }[] = [];
    const db = {
      prepare(query: string) {
        let params: unknown[] = [];
        return {
          bind(...values: unknown[]) { params = values; return this; },
          async run() {
            const { changes } = sql.prepare(query).run(...params);
            runs.push({ query, params, changes });
            return { meta: { changes } };
          },
        };
      },
    } as unknown as D1Database;

    await recoverStalledBroadcasts(db);

    expect(runs.map((r) => r.changes)).toEqual([0, 0, 0, 1]);
    const inline = runs[3]!;
    const plan = (sql.prepare(`EXPLAIN QUERY PLAN ${inline.query}`).all(...inline.params) as { detail: string }[])
      .map((r) => r.detail);
    expect(plan.some((d) => d.includes('idx_broadcasts_status'))).toBe(true);
    expect(plan.some((d) => /SCAN (broadcasts|ml|messages_log)\b/.test(d))).toBe(false);
  });
});

describe('expireRequeuedBroadcasts cost', () => {
  it.each([1, 100, 1000])('uses only selected primary keys with %i unrelated reservations', async (count) => {
    const sql = new Database(':memory:');
    opened.push(sql);
    sql.exec(schema);
    const insert = sql.prepare(
      `INSERT INTO broadcasts(id,title,message_type,message_content,target_type,status,scheduled_at,batch_lock_at)
       VALUES(?,'t','text','x','all','scheduled',?,?)`,
    );
    sql.transaction(() => {
      for (let i = 0; i < count; i++) insert.run(`ordinary-${i}`, '2000-01-01', null);
      for (let i = 0; i < 101; i++) insert.run(`retry-${i}`, '2000-01-01', '2000-01-01');
    })();
    const candidates = sql.prepare("SELECT * FROM broadcasts WHERE id LIKE 'retry-%'").all() as Broadcast[];
    // A reservation re-edited after the scan must not be expired.
    sql.prepare("UPDATE broadcasts SET scheduled_at = ? WHERE id = 'retry-0'").run(new Date().toISOString());

    const prepare = vi.fn((query: string) => ({
      bind: (...params: unknown[]) => ({
        async run() {
          const plan = sql.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params) as { detail: string }[];
          expect(plan.filter(({ detail }) => /SEARCH (broadcasts|b).*\(id=\?\)/.test(detail))).toHaveLength(2);
          expect(plan.some(({ detail }) => /SCAN (broadcasts|b)\b/.test(detail))).toBe(false);
          return sql.prepare(query).run(...params);
        },
      }),
    }));
    await expireRequeuedBroadcasts({ prepare } as unknown as D1Database, candidates);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(sql.prepare("SELECT COUNT(*) AS n FROM broadcasts WHERE status = 'draft'").get()).toEqual({ n: 99 });
    expect(sql.prepare("SELECT COUNT(*) AS n FROM broadcasts WHERE status = 'scheduled'").get()).toEqual({ n: count + 2 });
  });
});
