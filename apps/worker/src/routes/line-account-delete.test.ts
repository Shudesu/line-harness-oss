// DELETE /api/line-accounts/:id を本番と同じスキーマ（外部キー有効）で通す。
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, test } from 'vitest';
import { Hono } from 'hono';
import { addPoolAccount, createLineAccount, createTrafficPool } from '@line-crm/db';
import { sqliteD1 } from '../test-support/sqlite-d1.js';
import { lineAccounts } from './line-accounts.js';

const BOOTSTRAP = readFileSync(
  new URL('../../../../packages/db/bootstrap.sql', import.meta.url).pathname,
  'utf8',
);

let fixture: ReturnType<typeof sqliteD1>;

function app() {
  const hono = new Hono<{
    Variables: { staff: { id: string; role: 'owner' } };
    Bindings: { DB: D1Database };
  }>();
  hono.use('*', async (c, next) => {
    c.set('staff', { id: 'test-staff', role: 'owner' });
    c.env = { DB: fixture.db };
    await next();
  });
  hono.route('/', lineAccounts);
  return hono;
}

const remove = (id: string) => app().request(`/api/line-accounts/${id}`, { method: 'DELETE' });
const count = (table: string) =>
  (fixture.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

/** 登録 API と同じく、アカウントを作って main プールに入れる。 */
async function connect(channelId: string, poolId?: string) {
  const account = await createLineAccount(fixture.db, {
    channelId,
    name: `acc-${channelId}`,
    channelAccessToken: 'token',
    channelSecret: 'secret',
  });
  if (poolId) {
    await addPoolAccount(fixture.db, poolId, account.id);
    return { account, poolId };
  }
  const pool = await createTrafficPool(fixture.db, {
    slug: 'main',
    name: 'メインプール',
    activeAccountId: account.id,
  });
  return { account, poolId: pool.id };
}

beforeEach(() => {
  fixture = sqliteD1();
  fixture.sqlite.exec(BOOTSTRAP);
  expect(fixture.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
});

describe('DELETE /api/line-accounts/:id', () => {
  test('登録しただけの唯一のアカウントは削除できる（自動作成の main プールも片付く）', async () => {
    const { account } = await connect('1000000001');

    const res = await remove(account.id);

    expect(res.status).toBe(200);
    expect(count('line_accounts')).toBe(0);
    expect(count('traffic_pools')).toBe(0);
    expect(count('pool_accounts')).toBe(0);
  });

  test('プールの代表アカウントを消すと、代表が残りのアカウントに移る', async () => {
    const first = await connect('1000000001');
    const second = await connect('1000000002', first.poolId);

    const res = await remove(first.account.id);

    expect(res.status).toBe(200);
    expect(
      fixture.sqlite.prepare('SELECT active_account_id AS id FROM traffic_pools').get(),
    ).toEqual({ id: second.account.id });
  });

  test('友だちが残るアカウントは 500 ではなく 409 と理由を返し、何も変えない', async () => {
    const { account } = await connect('1000000001');
    fixture.sqlite
      .prepare('INSERT INTO friends (id, line_user_id, line_account_id) VALUES (?, ?, ?)')
      .run('f1', 'U1', account.id);

    const res = await remove(account.id);
    const body = (await res.json()) as { error: string };

    expect(res.status).toBe(409);
    expect(body.error).toContain('友だち');
    expect(body.error).toContain('無効');
    expect(count('line_accounts')).toBe(1);
    expect(count('friends')).toBe(1);
    expect(count('traffic_pools')).toBe(1);
  });

  test('自分で作った流入プールに残る唯一のアカウントは、プールを消さずに 409', async () => {
    const { account } = await connect('1000000001');
    await createTrafficPool(fixture.db, { slug: 'lp', name: 'LP用', activeAccountId: account.id });

    const res = await remove(account.id);
    const body = (await res.json()) as { error: string };

    expect(res.status).toBe(409);
    expect(body.error).toContain('流入プール');
    expect(count('traffic_pools')).toBe(2);
    expect(count('line_accounts')).toBe(1);
  });

  test('代表アカウントにリッチメニューや計測リンクがあれば、消さずに 409', async () => {
    const { account } = await connect('1000000001');
    fixture.sqlite
      .prepare('INSERT INTO tracked_links (id, name, original_url, line_account_id) VALUES (?, ?, ?, ?)')
      .run('l1', 'link', 'https://example.com', account.id);

    const res = await remove(account.id);

    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain('計測リンク');
    expect(count('line_accounts')).toBe(1);
  });

  test.each([
    ['単一アカウント', (id: string) => [id, null]],
    ['複数アカウント', (id: string) => [null, JSON.stringify([id])]],
  ])('代表アカウントに予約中の配信（%s）があれば、消さずに 409', async (_label, sender) => {
    const { account } = await connect('1000000001');
    fixture.sqlite
      .prepare(
        `INSERT INTO broadcasts (id, title, message_type, message_content, target_type, status, line_account_id, account_ids)
         VALUES ('b1', 't', 'text', 'm', 'all', 'scheduled', ?, ?)`,
      )
      .run(...sender(account.id));

    const res = await remove(account.id);

    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain('配信');
    expect(count('line_accounts')).toBe(1);
  });

  test('残りが無効なアカウントだけなら、代表を移さず 409', async () => {
    const first = await connect('1000000001');
    const second = await connect('1000000002', first.poolId);
    fixture.sqlite.prepare('UPDATE line_accounts SET is_active = 0 WHERE id = ?').run(second.account.id);

    expect((await remove(first.account.id)).status).toBe(409);
    expect(count('line_accounts')).toBe(2);
  });

  test('確認の直後に流入経路が増えたら、プールもアカウントも残して 409', async () => {
    const { account, poolId } = await connect('1000000001');
    const batch = fixture.db.batch.bind(fixture.db);
    fixture.db.batch = (async (statements: D1PreparedStatement[]) => {
      fixture.sqlite
        .prepare('INSERT INTO entry_routes (id, ref_code, name, pool_id) VALUES (?, ?, ?, ?)')
        .run('e1', 'ref', 'route', poolId);
      return batch(statements);
    }) as D1Database['batch'];

    expect((await remove(account.id)).status).toBe(409);
    expect(count('line_accounts')).toBe(1);
    expect(fixture.sqlite.prepare('SELECT pool_id AS id FROM entry_routes').get()).toEqual({ id: poolId });
  });

  /** 確認が終わって書き込みが始まる直前に、別の操作が割り込んだことにする。 */
  function interleave(action: () => void) {
    const batch = fixture.db.batch.bind(fixture.db);
    fixture.db.batch = (async (statements: D1PreparedStatement[]) => {
      action();
      return batch(statements);
    }) as D1Database['batch'];
  }

  test.each([
    ['リッチメニュー', "INSERT INTO rich_menu_groups (id, account_id, name, chat_bar_text, size) VALUES ('r1', ?, 'n', 't', 'large')", 'rich_menu_groups'],
    ['計測リンク', "INSERT INTO tracked_links (id, name, original_url, line_account_id) VALUES ('l1', 'n', 'https://example.com', ?)", 'tracked_links'],
    ['予約中の配信', "INSERT INTO broadcasts (id, title, message_type, message_content, target_type, status, line_account_id) VALUES ('b1', 't', 'text', 'm', 'all', 'scheduled', ?)", 'broadcasts'],
  ])('確認の直後に%sが増えたら、代表の付け替えもアカウントの削除もせず 409', async (_label, sql, table) => {
    const first = await connect('1000000001');
    const second = await connect('1000000002', first.poolId);
    interleave(() => void fixture.sqlite.prepare(sql).run(first.account.id));

    const res = await remove(first.account.id);

    expect(res.status).toBe(409);
    expect(count('line_accounts')).toBe(2);
    expect(count(table)).toBe(1);
    expect(
      fixture.sqlite.prepare('SELECT active_account_id AS id FROM traffic_pools').get(),
    ).toEqual({ id: first.account.id });
    expect(second.account.id).not.toBe(first.account.id);
  });

  test('確認の直後に移し先が無効になったら、古い候補を代表にせず全体を戻す', async () => {
    const first = await connect('1000000001');
    const second = await connect('1000000002', first.poolId);
    interleave(() => void fixture.sqlite.prepare('UPDATE line_accounts SET is_active = 0 WHERE id = ?').run(second.account.id));

    expect((await remove(first.account.id)).status).toBe(409);
    expect(count('line_accounts')).toBe(2);
    expect(
      fixture.sqlite.prepare('SELECT active_account_id AS id FROM traffic_pools').get(),
    ).toEqual({ id: first.account.id });
  });

  test('確認の直後に移し先がプールから外れても、同じく全体を戻す', async () => {
    const first = await connect('1000000001');
    const second = await connect('1000000002', first.poolId);
    interleave(() => void fixture.sqlite.prepare('DELETE FROM pool_accounts WHERE line_account_id = ?').run(second.account.id));

    expect((await remove(first.account.id)).status).toBe(409);
    expect(count('line_accounts')).toBe(2);
  });

  test.each([
    ['名前を変えた', "UPDATE traffic_pools SET name = 'LP用', updated_at = '2999-01-01T00:00:00'"],
    ['停止した', "UPDATE traffic_pools SET is_active = 0, updated_at = '2999-01-01T00:00:00'"],
    ['更新した', "UPDATE traffic_pools SET updated_at = '2999-01-01T00:00:00'"],
  ])('利用者が%s main プールは、最後のアカウントでも消さずに 409', async (_label, sql) => {
    const { account } = await connect('1000000001');
    fixture.sqlite.exec(sql);

    const res = await remove(account.id);

    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain('流入プール');
    expect(count('traffic_pools')).toBe(1);
    expect(count('line_accounts')).toBe(1);
  });

  test('代表を移したあとの最後のアカウントも、手を加えていない main プールごと削除できる', async () => {
    const first = await connect('1000000001');
    const second = await connect('1000000002', first.poolId);

    expect((await remove(first.account.id)).status).toBe(200);
    expect((await remove(second.account.id)).status).toBe(200);
    expect(count('line_accounts')).toBe(0);
    expect(count('traffic_pools')).toBe(0);
  });

  test('送信元未指定の予約配信がある最後のアカウントは、消さずに 409', async () => {
    const { account } = await connect('1000000001');
    fixture.sqlite
      .prepare("INSERT INTO broadcasts (id, title, message_type, message_content, target_type, status) VALUES ('b1', 't', 'text', 'm', 'all', 'sending')")
      .run();

    expect((await remove(account.id)).status).toBe(409);
    expect(count('line_accounts')).toBe(1);
  });

  test('プールが無い最後のアカウントでも、送信元未指定の予約配信があれば消さずに 409', async () => {
    const account = await createLineAccount(fixture.db, {
      channelId: '1000000001',
      name: 'no-pool',
      channelAccessToken: 'token',
      channelSecret: 'secret',
    });
    const insert = "INSERT OR IGNORE INTO broadcasts (id, title, message_type, message_content, target_type, status) VALUES ('b1', 't', 'text', 'm', 'all', 'scheduled')";
    interleave(() => void fixture.sqlite.prepare(insert).run());
    expect((await remove(account.id)).status).toBe(409);
    expect(count('line_accounts')).toBe(1);
    // 事前確認の側でも止まる。
    expect((await remove(account.id)).status).toBe(409);
    expect((await remove('nope')).status).toBe(200);
  });

  test('同時に走った別の削除が先に終えていたら、409 ではなく成功扱い', async () => {
    const first = await connect('1000000001');
    await connect('1000000002', first.poolId);
    const batch = fixture.db.batch.bind(fixture.db);
    let raced = false;
    fixture.db.batch = (async (statements: D1PreparedStatement[]) => {
      if (!raced) {
        raced = true;
        expect((await remove(first.account.id)).status).toBe(200);
      }
      return batch(statements);
    }) as D1Database['batch'];

    expect((await remove(first.account.id)).status).toBe(200);
    expect(count('line_accounts')).toBe(1);
  });

  test('account_ids 列が無い古いスキーマでも、送信元未指定の予約配信があれば最後のアカウントを消さない', async () => {
    const { account } = await connect('1000000001');
    fixture.sqlite.exec('ALTER TABLE broadcasts DROP COLUMN account_ids');
    fixture.sqlite
      .prepare("INSERT INTO broadcasts (id, title, message_type, message_content, target_type, status) VALUES ('b1', 't', 'text', 'm', 'all', 'scheduled')")
      .run();

    expect((await remove(account.id)).status).toBe(409);
    expect(count('line_accounts')).toBe(1);
    fixture.sqlite.exec('DELETE FROM broadcasts');
    expect((await remove(account.id)).status).toBe(200);
  });

  test('配信の確認は status の索引を使い、送信済みの履歴が増えても読む範囲は変わらない', async () => {
    for (const rows of [1, 100, 1000]) {
      fixture = sqliteD1();
      fixture.sqlite.exec(BOOTSTRAP);
      const insert = fixture.sqlite.prepare(
        "INSERT INTO broadcasts (id, title, message_type, message_content, target_type, status, account_ids) VALUES (?, 't', 'text', 'm', 'all', 'sent', '[\"x\"]')",
      );
      fixture.sqlite.transaction(() => {
        for (let i = 0; i < rows; i += 1) insert.run(`b${i}`);
      })();
      // 手書きの写しではなく、削除が実際に流す SQL を調べる。
      const { account } = await connect('1000000001');
      const issued: string[] = [];
      const prepare = fixture.db.prepare.bind(fixture.db);
      fixture.db.prepare = ((sql: string) => (issued.push(sql), prepare(sql))) as D1Database['prepare'];
      expect((await remove(account.id)).status).toBe(200);

      const broadcastSql = issued.filter((sql) => /FROM broadcasts/.test(sql));
      // 事前確認1回と、書き込み時の再確認（プール削除・アカウント削除）。
      expect(broadcastSql.length).toBeGreaterThanOrEqual(3);
      for (const sql of broadcastSql) {
        const plan = fixture.sqlite
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all(...Array<string>(sql.split('?').length - 1).fill('a'))
          .map((r) => (r as { detail: string }).detail)
          .join('\n');
        expect(plan).toContain('idx_broadcasts_status');
        expect(plan).not.toMatch(/SCAN broadcasts\b/);
      }
    }
  });

  test('削除のために流すSQLの数は、関係ない行が1000倍あっても変わらない', async () => {
    const sqlCount = async (unrelated: number) => {
      fixture = sqliteD1();
      fixture.sqlite.exec(BOOTSTRAP);
      const first = await connect('1000000001');
      const other = await connect('1000000002', first.poolId);
      const insert = fixture.sqlite.prepare('INSERT INTO friends (id, line_user_id, line_account_id) VALUES (?, ?, ?)');
      fixture.sqlite.transaction(() => {
        for (let i = 0; i < unrelated; i += 1) insert.run(`f${i}`, `U${i}`, other.account.id);
      })();
      let n = 0;
      const prepare = fixture.db.prepare.bind(fixture.db);
      fixture.db.prepare = ((sql: string) => (n += 1, prepare(sql))) as D1Database['prepare'];
      expect((await remove(first.account.id)).status).toBe(200);
      return n;
    };

    expect(await sqlCount(1000)).toBe(await sqlCount(1));
  });

  test('存在しないアカウントの削除は今までどおり成功扱い（再実行できる）', async () => {
    expect((await remove('nope')).status).toBe(200);
  });
});
