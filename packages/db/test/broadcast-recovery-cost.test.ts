import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { recoverStalledBroadcasts } from '../src/broadcasts.js';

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
