import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { URL as NodeURL } from 'node:url';
import type { LineClient } from '@line-crm/line-sdk';

// 回帰: シナリオ到達タグ (on_reach_tag_id) は plain INSERT だけでは
// タグ起点のオートメーション (リッチメニュー切替等) が動かない。tag_change の発火まで必要。
// 非公開版と公開版で付与の実装が違うので、ソースの文字列ではなく実際の動き (イベントバスへの
// 発火) を確かめる。

const fireEvent = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => {}));
vi.mock('./event-bus.js', () => ({ fireEvent }));

const lineClient = vi.hoisted(() => ({
  pushMessage: vi.fn(async () => ({})),
  replyMessage: vi.fn(async () => ({})),
}));
vi.mock('@line-crm/line-sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@line-crm/line-sdk')>()),
  LineClient: vi.fn(() => lineClient),
}));

import { processStepDeliveries } from './step-delivery.js';
import { pushImmediateFirstStep } from './immediate-first-step.js';

type Sqlite = {
  exec(sql: string): unknown;
  prepare(sql: string): {
    reader: boolean;
    get(...values: unknown[]): unknown;
    all(...values: unknown[]): unknown[];
    run(...values: unknown[]): { changes: number };
  };
  close(): void;
};

// 公開版にも書き出すテストなので、非公開版の test-support には依存しない。
const Database = createRequire(import.meta.url)('better-sqlite3') as new (path: string) => Sqlite;
const schema = readFileSync(new NodeURL('../../../../packages/db/bootstrap.sql', import.meta.url), 'utf8');

function d1(sqlite: Sqlite): D1Database {
  const prepare = (sql: string, values: unknown[] = []) => ({
    bind: (...next: unknown[]) => prepare(sql, next),
    first: async () => sqlite.prepare(sql).get(...values) ?? null,
    all: async () => ({ success: true, results: sqlite.prepare(sql).all(...values), meta: {} }),
    run: async () => {
      const statement = sqlite.prepare(sql);
      if (statement.reader) return { success: true, results: statement.all(...values), meta: { changes: 0 } };
      return { success: true, results: [], meta: { changes: statement.run(...values).changes } };
    },
  });
  return {
    prepare,
    batch: async (statements: { run(): Promise<unknown> }[]) => {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  } as unknown as D1Database;
}

describe('scenario reach tag fires tag_change', () => {
  let sqlite: Sqlite;
  let db: D1Database;

  beforeEach(() => {
    vi.clearAllMocks();
    sqlite = new Database(':memory:');
    sqlite.exec(schema);
    sqlite.exec(`
      INSERT INTO line_accounts (id, channel_id, name, channel_access_token, channel_secret)
        VALUES ('acc', 'ch', 'account', 'token', 'secret');
      INSERT INTO friends (id, line_user_id, display_name, line_account_id)
        VALUES ('friend', 'U-friend', 'friend', 'acc');
      INSERT INTO tags (id, name) VALUES ('reach', 'reach');
      INSERT INTO scenarios (id, name, trigger_type, line_account_id)
        VALUES ('scenario', 'scenario', 'manual', 'acc');
      INSERT INTO scenario_steps (id, scenario_id, step_order, delay_minutes, message_type, message_content, on_reach_tag_id)
        VALUES ('step', 'scenario', 1, 0, 'text', 'hello', 'reach');
      INSERT INTO friend_scenarios (id, friend_id, scenario_id, current_step_order, status, next_delivery_at)
        VALUES ('enrollment', 'friend', 'scenario', 0, 'active', '2020-01-01T00:00:00.000+09:00');
    `);
    db = d1(sqlite);
  });

  afterEach(() => sqlite.close());

  const paths: [string, () => Promise<unknown>][] = [
    ['scheduled delivery', () => processStepDeliveries(db, lineClient as unknown as LineClient)],
    [
      'immediate first step',
      () =>
        pushImmediateFirstStep(db, 'friend', 'scenario', {
          defaultAccessToken: 'token',
        }),
    ],
  ];

  for (const [name, deliver] of paths) {
    it(`${name} attaches the reach tag and fires tag_change once`, async () => {
      await deliver();

      expect(lineClient.pushMessage).toHaveBeenCalledTimes(1);
      expect(sqlite.prepare("SELECT tag_id FROM friend_tags WHERE friend_id = 'friend'").all()).toEqual([
        { tag_id: 'reach' },
      ]);
      const tagChanges = fireEvent.mock.calls.filter((call) => call[1] === 'tag_change');
      expect(tagChanges).toHaveLength(1);
      expect(tagChanges[0][2]).toMatchObject({
        friendId: 'friend',
        eventData: { tagId: 'reach', action: 'add' },
      });
    });
  }
});
