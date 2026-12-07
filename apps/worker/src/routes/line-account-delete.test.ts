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

  test('代表アカウントに紐づくシナリオがあれば、消さずに 409', async () => {
    const { account } = await connect('1000000001');
    fixture.sqlite
      .prepare(`INSERT INTO scenarios (id, name, trigger_type, line_account_id) VALUES ('s1', 's', 'manual', ?)`)
      .run(account.id);

    const res = await remove(account.id);

    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain('シナリオ');
    expect(count('line_accounts')).toBe(1);
  });

  test('代表アカウントを送信元にした下書きがあれば、消さずに 409', async () => {
    const { account } = await connect('1000000001');
    fixture.sqlite
      .prepare(
        `INSERT INTO broadcasts (id, title, message_type, message_content, target_type, status, line_account_id)
         VALUES ('b1', 't', 'text', 'm', 'all', 'draft', ?)`,
      )
      .run(account.id);

    expect((await remove(account.id)).status).toBe(409);
    expect(count('line_accounts')).toBe(1);
  });

  test('確認の直後に配信が予約されたら、プールもアカウントも残して 409', async () => {
    const { account } = await connect('1000000001');
    const batch = fixture.db.batch.bind(fixture.db);
    fixture.db.batch = (async (statements: D1PreparedStatement[]) => {
      fixture.sqlite
        .prepare(
          `INSERT INTO broadcasts (id, title, message_type, message_content, target_type, status, line_account_id)
           VALUES ('b1', 't', 'text', 'm', 'all', 'scheduled', ?)`,
        )
        .run(account.id);
      return batch(statements);
    }) as D1Database['batch'];

    const res = await remove(account.id);

    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain('配信');
    expect(count('line_accounts')).toBe(1);
    expect(count('traffic_pools')).toBe(1);
  });

  test('存在しないアカウントの削除は今までどおり成功扱い（再実行できる）', async () => {
    expect((await remove('nope')).status).toBe(200);
  });
});
