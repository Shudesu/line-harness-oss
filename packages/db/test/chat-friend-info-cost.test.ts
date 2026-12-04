import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { accountSettings } from '../../../apps/worker/src/routes/account-settings.js';
import {
  getChatFriendInfoSettings,
  normalizeChatFriendInfoSettings,
  setChatFriendInfoSettings,
} from '../src/account-settings';

const schema = readFileSync(new URL('../bootstrap.sql', import.meta.url), 'utf8');

// The chat screen reads the setting once each time the 友だち詳細 panel mounts
// (switching chats does not re-read it); owners/admins write it only when they
// save the dialog. Both must stay one statement on the
// UNIQUE(line_account_id, key) index however many other settings, accounts
// and friends exist.
function setup(unrelated: number) {
  const sql = new Database(':memory:');
  sql.exec(schema);
  const calls: { q: string; args: unknown[] }[] = [];
  const db = {
    prepare(q: string) {
      const call = { q, args: [] as unknown[] };
      calls.push(call);
      return {
        bind(...args: unknown[]) {
          call.args = args;
          return this;
        },
        async first() {
          return sql.prepare(q).get(...call.args) ?? null;
        },
        async run() {
          return { meta: { changes: sql.prepare(q).run(...call.args).changes } };
        },
      };
    },
  } as unknown as D1Database;
  const setting = sql.prepare(
    'INSERT INTO account_settings(id,line_account_id,key,value) VALUES(?,?,?,?)',
  );
  const friend = sql.prepare('INSERT INTO friends(id,line_user_id,metadata) VALUES(?,?,?)');
  sql.transaction(() => {
    for (let i = 0; i < unrelated; i++) {
      // Other accounts' settings, other global keys, and friends with metadata.
      setting.run(`a${i}`, `account-${i}`, 'chat_friend_info', '{"tagMode":"selected","tagIds":["t"]}');
      setting.run(`g${i}`, '__global__', `other_key_${i}`, '"x"');
      friend.run(`f${i}`, `U${i}`, '{"company_name":"synthetic"}');
    }
  })();
  const plan = (call: { q: string; args: unknown[] }) =>
    (sql.prepare('EXPLAIN QUERY PLAN ' + call.q).all(...call.args) as { detail: string }[])
      .map((row) => row.detail)
      .join(' ');
  return { sql, db, calls, plan };
}

describe('chat friend-info settings reads and writes', () => {
  it.each([100, 10_000, 100_000])(
    'stays one indexed statement per call with %i unrelated settings and friends',
    async (unrelated) => {
      const s = setup(unrelated);
      try {
        // Read through the real route the chat screen calls.
        s.calls.length = 0;
        const read = await accountSettings.request('/api/account-settings/chat-friend-info', {}, { DB: s.db });
        expect(read.status).toBe(200);
        expect(((await read.json()) as { data: { metadataMode: string } }).data.metadataMode).toBe('all');
        expect(s.calls).toHaveLength(1);
        expect(s.plan(s.calls[0]!)).toMatch(/SEARCH account_settings USING INDEX \S+ \(line_account_id=\? AND key=\?\)/);

        // Save once (the PUT route stores through this helper), then read back.
        s.calls.length = 0;
        const saved = normalizeChatFriendInfoSettings({ metadataMode: 'selected', metadataFields: [{ key: 'company_name' }] });
        await setChatFriendInfoSettings(s.db, '__global__', saved);
        expect(s.calls).toHaveLength(1);
        expect(s.calls[0]!.q).toMatch(/ON CONFLICT \(line_account_id, key\) DO UPDATE/);
        s.calls.length = 0;
        expect(await getChatFriendInfoSettings(s.db, '__global__')).toEqual(saved);
        expect(s.calls).toHaveLength(1);
        expect(
          s.sql.prepare("SELECT COUNT(*) AS n FROM account_settings WHERE key = 'chat_friend_info'").get(),
        ).toEqual({ n: unrelated + 1 });

        // The plan check catches a lookup that stops using the index.
        const scan = { q: s.calls[0]!.q.replace('line_account_id = ?', '+line_account_id = ?').replace('key = ?', '+key = ?'), args: s.calls[0]!.args };
        expect(s.plan(scan)).toMatch(/SCAN account_settings/);
      } finally {
        s.sql.close();
      }
    },
  );
});
