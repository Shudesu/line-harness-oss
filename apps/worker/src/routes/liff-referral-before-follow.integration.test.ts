import { URL } from 'node:url';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { claimPendingRefClicks } from '@line-crm/db';
import { sqliteD1 } from '../test-support/sqlite-d1.js';
import type { Env } from '../index.js';
import { liffRoutes } from './liff.js';
import { handleWebhookEventForTest as handleLineWebhookEvent } from './webhook.js';

// Regression: a first-time user opens a referral link (/r/:ref → LIFF). The
// LIFF page calls /api/liff/link BEFORE the user adds the bot, gets 404 (no
// friends row yet) and the ref used to be dropped. When the follow webhook
// then created the friend, 流入元 (friends.ref_code / ref_tracking) and the
// referral link's tag were never recorded.

const schema = readFileSync(new URL('../../../../packages/db/bootstrap.sql', import.meta.url), 'utf8');
const opened: ReturnType<typeof sqliteD1>[] = [];

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url === 'https://api.line.me/oauth2/v2.1/verify') {
      return new Response(JSON.stringify({ sub: 'U-new-user', name: 'New' }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }));
});
afterEach(() => {
  for (const db of opened.splice(0)) db.sqlite.close();
  vi.unstubAllGlobals();
});

function setup() {
  const s = sqliteD1();
  opened.push(s);
  s.sqlite.exec(schema);
  s.sqlite.prepare(`INSERT INTO tags (id, name) VALUES ('TAG-ref', 'リファラルA')`).run();
  s.sqlite
    .prepare(`INSERT INTO entry_routes (id, ref_code, name, tag_id) VALUES ('ER-1', 'campaign-a', 'Campaign A', 'TAG-ref')`)
    .run();
  const env = {
    DB: s.db,
    LINE_LOGIN_CHANNEL_ID: '2000000000',
    LINE_CHANNEL_ACCESS_TOKEN: 'token',
    WORKER_URL: 'https://worker.example',
  } as unknown as Env['Bindings'];
  const app = new Hono<Env>();
  app.route('/', liffRoutes);
  const link = (ref: string) =>
    app.request(
      'https://worker.example/api/liff/link',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken: 'tok', ref }) },
      env,
    );
  const lineClient = {
    getProfile: vi.fn(async () => ({ userId: 'U-new-user', displayName: 'New' })),
    pushMessage: vi.fn(async () => ({})),
    replyMessage: vi.fn(async () => ({})),
  };
  const follow = (lineAccountId: string | null = null) =>
    handleLineWebhookEvent(
      s.db,
      lineClient as never,
      { type: 'follow', source: { type: 'user', userId: 'U-new-user' }, replyToken: 'r', timestamp: 1, mode: 'active' } as never,
      'token',
      lineAccountId,
      'https://worker.example',
    );
  return { ...s, env, link, follow, lineClient };
}

test('ref + tag from a referral link opened before the friend add are recorded on follow', async () => {
  const s = setup();

  // 1) LIFF before friend add: friend row does not exist yet → 404 (unchanged).
  const res = await s.link('campaign-a');
  expect(res.status).toBe(404);

  // 2) User adds the bot → follow webhook creates the friend.
  await s.follow();

  const friend = s.sqlite.prepare(`SELECT id, ref_code FROM friends WHERE line_user_id = 'U-new-user'`).get() as { id: string; ref_code: string | null };
  expect(friend.ref_code).toBe('campaign-a');
  expect(s.sqlite.prepare(`SELECT tag_id FROM friend_tags WHERE friend_id = ?`).all(friend.id)).toEqual([{ tag_id: 'TAG-ref' }]);
  // The pending click row itself became the friend's touch: exactly one row,
  // and the internal LINE-userId marker is cleared.
  expect(s.sqlite.prepare(`SELECT ref_code, entry_route_id, source_url FROM ref_tracking`).all()).toEqual([
    { ref_code: 'campaign-a', entry_route_id: 'ER-1', source_url: null },
  ]);
  expect(s.sqlite.prepare(`SELECT count(*) n FROM ref_tracking WHERE friend_id = ?`).get(friend.id)).toEqual({ n: 1 });
});

test('a pending click parked for another LINE account is not attributed', async () => {
  const s = setup();
  s.sqlite
    .prepare(`INSERT INTO line_accounts (id, channel_id, name, channel_access_token, channel_secret) VALUES ('ACC-self', 'c-self', 'self', 't', 's')`)
    .run();
  s.sqlite
    .prepare(`INSERT INTO ref_tracking (id, ref_code, friend_id, entry_route_id, source_url, created_at) VALUES ('RT-x', 'campaign-a', NULL, 'ER-1', 'liff-pending:ACC-other:U-new-user', ?)`)
    .run(new Date().toISOString());
  await s.follow('ACC-self');
  const friend = s.sqlite.prepare(`SELECT id, ref_code FROM friends WHERE line_user_id = 'U-new-user'`).get() as { id: string; ref_code: string | null };
  expect(friend.ref_code).toBeNull();
  expect(s.sqlite.prepare(`SELECT friend_id FROM ref_tracking WHERE id = 'RT-x'`).get()).toEqual({ friend_id: null });
}, 10_000);

test('follow without a prior referral click records no ref (unchanged behavior)', async () => {
  const s = setup();
  await s.follow();
  const friend = s.sqlite.prepare(`SELECT id, ref_code FROM friends WHERE line_user_id = 'U-new-user'`).get() as { id: string; ref_code: string | null };
  expect(friend.ref_code).toBeNull();
  expect(s.sqlite.prepare(`SELECT count(*) n FROM friend_tags WHERE friend_id = ?`).get(friend.id)).toEqual({ n: 0 });
}, 10_000);

test('X Harness one-time tokens are never parked as a pending ref', async () => {
  const s = setup();
  expect((await s.link('xh:secret')).status).toBe(404);
  expect(s.sqlite.prepare(`SELECT count(*) n FROM ref_tracking`).get()).toEqual({ n: 0 });
});

test('unspecified-account follow does not claim a pending click parked for an explicit account', async () => {
  const s = setup();
  s.sqlite
    .prepare(`INSERT INTO ref_tracking (id, ref_code, friend_id, entry_route_id, source_url, created_at) VALUES ('RT-y', 'campaign-a', NULL, 'ER-1', 'liff-pending:ACC-other:U-new-user', ?)`)
    .run(new Date().toISOString());
  await s.follow(null);
  const friend = s.sqlite.prepare(`SELECT id, ref_code FROM friends WHERE line_user_id = 'U-new-user'`).get() as { id: string; ref_code: string | null };
  expect(friend.ref_code).toBeNull();
  expect(s.sqlite.prepare(`SELECT count(*) n FROM friend_tags WHERE friend_id = ?`).get(friend.id)).toEqual({ n: 0 });
  expect(s.sqlite.prepare(`SELECT friend_id FROM ref_tracking WHERE id = 'RT-y'`).get()).toEqual({ friend_id: null });
}, 10_000);

test('race: follow finished before the pending click was saved → re-link after saving still attributes', async () => {
  const s = setup();
  await s.follow(); // friend already exists, no pending click yet
  const { recordPendingRefClick } = await import('@line-crm/db');
  const { applyPendingReferral } = await import('../services/pending-referral.js');
  await recordPendingRefClick(s.db, { lineUserId: 'U-new-user', lineAccountId: null, refCode: 'campaign-a', entryRouteId: 'ER-1' });
  const friend = s.sqlite.prepare(`SELECT id FROM friends WHERE line_user_id = 'U-new-user'`).get() as { id: string };
  await applyPendingReferral(s.db, { lineUserId: 'U-new-user', lineAccountId: null, friendId: friend.id, defaultAccessToken: 'token', workerUrl: 'https://worker.example' });
  expect(s.sqlite.prepare(`SELECT ref_code FROM friends WHERE id = ?`).get(friend.id)).toEqual({ ref_code: 'campaign-a' });
  expect(s.sqlite.prepare(`SELECT tag_id FROM friend_tags WHERE friend_id = ?`).all(friend.id)).toEqual([{ tag_id: 'TAG-ref' }]);
}, 10_000);

test('main bot registered without login_channel_id: LIFF parks under the same account the follow webhook uses', async () => {
  const s = setup();
  s.env.LINE_CHANNEL_SECRET = 'env-secret';
  s.sqlite
    .prepare(`INSERT INTO line_accounts (id, channel_id, name, channel_access_token, channel_secret) VALUES ('ACC-main', 'c-main', 'main', 't', 'env-secret')`)
    .run();

  expect((await s.link('campaign-a')).status).toBe(404);
  await s.follow('ACC-main');

  const friend = s.sqlite.prepare(`SELECT id, ref_code FROM friends WHERE line_user_id = 'U-new-user'`).get() as { id: string; ref_code: string | null };
  expect(friend.ref_code).toBe('campaign-a');
  expect(s.sqlite.prepare(`SELECT tag_id FROM friend_tags WHERE friend_id = ?`).all(friend.id)).toEqual([{ tag_id: 'TAG-ref' }]);
}, 10_000);

test('a sibling account friend appearing during the late re-check is not given the referral', async () => {
  const s = setup();
  s.sqlite.exec(`
    INSERT INTO line_accounts (id, channel_id, name, channel_access_token, channel_secret) VALUES ('ACC-sibling', 'c-sib', 'sibling', 't', 's');
    CREATE TRIGGER sibling_follow AFTER INSERT ON ref_tracking BEGIN
      INSERT INTO friends (id, line_user_id, line_account_id) VALUES ('F-sib', 'U-new-user', 'ACC-sibling');
    END;
  `);

  expect((await s.link('campaign-a')).status).toBe(404);

  expect(s.sqlite.prepare(`SELECT ref_code FROM friends WHERE id = 'F-sib'`).get()).toEqual({ ref_code: null });
  expect(s.sqlite.prepare(`SELECT count(*) n FROM friend_tags WHERE friend_id = 'F-sib'`).get()).toEqual({ n: 0 });
  expect(s.sqlite.prepare(`SELECT friend_id FROM ref_tracking`).get()).toEqual({ friend_id: null });
}, 10_000);

test('reserved refs are never parked, so a legacy route with that name cannot run on follow', async () => {
  const s = setup();
  s.sqlite
    .prepare(`INSERT INTO entry_routes (id, ref_code, name, tag_id) VALUES ('ER-legacy', 'dashboard', 'legacy', 'TAG-ref')`)
    .run();
  expect((await s.link('dashboard')).status).toBe(404);
  expect(s.sqlite.prepare(`SELECT count(*) n FROM ref_tracking`).get()).toEqual({ n: 0 });
});

test('an existing sibling account friend does not intercept a pending referral', async () => {
  const s = setup();
  s.sqlite.exec(`
    INSERT INTO line_accounts (id, channel_id, name, channel_access_token, channel_secret, login_channel_id)
      VALUES ('ACC-target', 'c-target', 'target', 't', 's', '2000000000');
    INSERT INTO line_accounts (id, channel_id, name, channel_access_token, channel_secret)
      VALUES ('ACC-sibling', 'c-sib', 'sibling', 't', 's');
    INSERT INTO friends (id, line_user_id, line_account_id) VALUES ('F-sib', 'U-new-user', 'ACC-sibling');
  `);

  expect((await s.link('campaign-a')).status).toBe(404);
  expect(s.sqlite.prepare(`SELECT ref_code FROM friends WHERE id = 'F-sib'`).get()).toEqual({ ref_code: null });
  expect(s.sqlite.prepare(`SELECT friend_id, source_url FROM ref_tracking`).get()).toEqual({
    friend_id: null,
    source_url: 'liff-pending:ACC-target:U-new-user',
  });
});

test('an unassigned legacy friend still receives an existing-friend referral', async () => {
  const s = setup();
  s.sqlite.exec(`
    INSERT INTO line_accounts (id, channel_id, name, channel_access_token, channel_secret, login_channel_id)
      VALUES ('ACC-target', 'c-target', 'target', 't', 's', '2000000000');
    INSERT INTO friends (id, line_user_id) VALUES ('F-legacy', 'U-new-user');
  `);

  expect((await s.link('campaign-a')).status).toBe(200);
  expect(s.sqlite.prepare(`SELECT ref_code FROM friends WHERE id = 'F-legacy'`).get()).toEqual({ ref_code: 'campaign-a' });
  expect(s.sqlite.prepare(`SELECT friend_id FROM ref_tracking`).get()).toEqual({ friend_id: 'F-legacy' });
});

test('a failed claim stays pending, and only one of two concurrent claims wins', async () => {
  const s = setup();
  await s.link('campaign-a');
  s.sqlite.prepare(`INSERT INTO friends (id, line_user_id, is_following) VALUES ('f-1', 'U-new-user', 1)`).run();
  const pending = () =>
    s.sqlite.prepare('SELECT COUNT(*) AS n FROM ref_tracking WHERE friend_id IS NULL').get() as { n: number };

  s.sqlite.exec(`CREATE TRIGGER fail_claim BEFORE UPDATE ON ref_tracking BEGIN SELECT RAISE(ABORT, 'synthetic'); END`);
  await expect(claimPendingRefClicks(s.db, 'U-new-user', null, 'f-1')).rejects.toThrow('synthetic');
  expect(pending()).toEqual({ n: 1 });
  expect(s.sqlite.prepare(`SELECT ref_code FROM friends WHERE id = 'f-1'`).get()).toEqual({ ref_code: null });
  s.sqlite.exec('DROP TRIGGER fail_claim');

  const results = await Promise.all([
    claimPendingRefClicks(s.db, 'U-new-user', null, 'f-1'),
    claimPendingRefClicks(s.db, 'U-new-user', null, 'f-1'),
  ]);
  expect(results.filter(Boolean)).toEqual(['campaign-a']);
});

test('a pending click for this account wins over a first-touch ref from another account', async () => {
  const s = setup();
  s.sqlite.exec(`
    INSERT INTO line_accounts (id, channel_id, name, channel_access_token, channel_secret) VALUES ('ACC-b', 'c-b', 'b', 't', 's');
    INSERT INTO friends (id, line_user_id, ref_code) VALUES ('F-1', 'U-new-user', 'campaign-old');
    INSERT INTO ref_tracking (id, ref_code, friend_id, entry_route_id, source_url, created_at)
      VALUES ('RT-b', 'campaign-a', NULL, 'ER-1', 'liff-pending:ACC-b:U-new-user', '${new Date().toISOString()}');
  `);

  await s.follow('ACC-b');

  expect(s.sqlite.prepare(`SELECT ref_code, last_ref_code FROM friends WHERE id = 'F-1'`).get())
    .toEqual({ ref_code: 'campaign-old', last_ref_code: 'campaign-a' });
  expect(s.sqlite.prepare(`SELECT tag_id FROM friend_tags WHERE friend_id = 'F-1'`).all()).toEqual([{ tag_id: 'TAG-ref' }]);
  expect(s.sqlite.prepare(`SELECT friend_id FROM ref_tracking WHERE id = 'RT-b'`).get()).toEqual({ friend_id: 'F-1' });
}, 10_000);

test('the new referral still drives the follow when LIFF claims the pending click first', async () => {
  const s = setup();
  s.sqlite.exec(`
    INSERT INTO line_accounts (id, channel_id, name, channel_access_token, channel_secret) VALUES ('ACC-b', 'c-b', 'b', 't', 's');
    INSERT INTO message_templates (id, name, message_type, message_content) VALUES ('TPL-a', 'intro', 'text', 'intro-a');
    UPDATE entry_routes SET intro_template_id = 'TPL-a' WHERE id = 'ER-1';
    INSERT INTO friends (id, line_user_id, ref_code) VALUES ('F-1', 'U-new-user', 'campaign-old');
    INSERT INTO ref_tracking (id, ref_code, friend_id, entry_route_id, source_url, created_at)
      VALUES ('RT-b', 'campaign-a', NULL, 'ER-1', 'liff-pending:ACC-b:U-new-user', '${new Date().toISOString()}');
  `);
  // The profile lookup runs after the friend is rebound and before the webhook claims.
  s.lineClient.getProfile.mockImplementationOnce(async () => {
    await claimPendingRefClicks(s.db, 'U-new-user', 'ACC-b', 'F-1');
    return { userId: 'U-new-user', displayName: 'New' };
  });

  await s.follow('ACC-b');

  expect(s.lineClient.pushMessage).toHaveBeenCalledWith('U-new-user', [expect.objectContaining({ text: 'intro-a' })]);
  expect(s.sqlite.prepare(`SELECT ref_code FROM friends WHERE id = 'F-1'`).get()).toEqual({ ref_code: 'campaign-old' });
}, 10_000);
