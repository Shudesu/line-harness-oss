import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyMileageRulesForEvent,
  postMileageEntry,
  processPendingMileageEvents,
  enqueueFollowingMileageMilestones,
  getMileageAdminOverview,
  getMileageEarningOpportunitiesForFriend,
  getMileageSelfInsights,
  getMileageSummaryForFriend,
  updateMileageRule,
} from '../src/mileage.js';
import { addTagToFriend, enqueueHistoricTagMileage } from '../src/tags.js';
import { updateFriendFollowStatus } from '../src/friends.js';

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BENIGN = /duplicate column name|already exists/i;
const FIXED_NOW = new Date('2026-08-10T00:00:00.000+09:00');

function execSafe(db: Database.Database, sql: string) {
  for (const statement of sql.split(/;\s*(?:\r?\n|$)/).map((item) => item.trim()).filter(Boolean)) {
    try { db.exec(statement); } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!BENIGN.test(message)) throw error;
    }
  }
}

function setupSqlite() {
  const db = new Database(':memory:');
  execSafe(db, readFileSync(join(PACKAGE_ROOT, 'schema.sql'), 'utf8'));
  for (const file of readdirSync(join(PACKAGE_ROOT, 'migrations')).filter((name) => name.endsWith('.sql')).sort()) {
    execSafe(db, readFileSync(join(PACKAGE_ROOT, 'migrations', file), 'utf8'));
  }
  db.prepare(`INSERT INTO users (id, display_name) VALUES ('user-1', '横断ユーザー')`).run();
  db.prepare(`INSERT INTO line_accounts (id, channel_id, name, channel_access_token, channel_secret)
              VALUES ('account-1', 'channel-1', '公式A', 'token', 'secret'),
                     ('account-2', 'channel-2', '公式B', 'token', 'secret')`).run();
  db.prepare(`INSERT INTO friends
                (id, line_user_id, display_name, picture_url, user_id, line_account_id)
              VALUES ('friend-1', 'U1', 'ユーザーA', 'https://example.com/a.jpg', 'user-1', 'account-1'),
                     ('friend-2', 'U2', 'ユーザーB', NULL, 'user-1', 'account-2')`).run();
  return db;
}

function asD1(sqlite: Database.Database): D1Database {
  return {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          const statement = sqlite.prepare(sql);
          return {
            async run() {
              const result = statement.run(...params);
              return { success: true, results: [], meta: { changes: result.changes } };
            },
            async first<T>() { return (statement.get(...params) as T) ?? null; },
            async all<T>() { return { success: true, results: statement.all(...params) as T[], meta: {} }; },
          };
        },
      };
    },
  } as unknown as D1Database;
}

describe('configurable mileage rules', () => {
  let sqlite: Database.Database;
  let db: D1Database;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(FIXED_NOW);
    sqlite = setupSqlite();
    db = asD1(sqlite);
  });

  afterEach(() => {
    sqlite.close();
    vi.useRealTimers();
  });


  it('uses beneficiary indexes before aggregating a wallet', async () => {
    let walletSql = '';
    let walletParams: unknown[] = [];
    const observed = {
      prepare(sql: string) {
        const statement = db.prepare(sql);
        return { bind(...params: unknown[]) {
          if (sql.includes('SELECT mp.name AS program_name')) {
            walletSql = sql;
            walletParams = params;
          }
          return statement.bind(...params);
        } };
      },
    } as unknown as D1Database;
    await getMileageSummaryForFriend(observed, 'friend-1');
    const plan = (sqlite.prepare('EXPLAIN QUERY PLAN ' + walletSql).all(...walletParams) as { detail: string }[])
      .map(row => row.detail).join('\n');
    expect(plan).toMatch(/idx_mileage_ledger_friend.*program_id=\? AND beneficiary_friend_id=\?/);
    expect(plan).toMatch(/idx_mileage_ledger_user.*program_id=\? AND beneficiary_user_id=\?/);
    expect(plan).toMatch(/SEARCH ml .*\(id=\?\)/);
    expect(plan).not.toMatch(/SEARCH ml .*\(program_id=\?\)/);
  });

  it('preserves cross-account wallet scope and all ledger states without double counting', async () => {
    sqlite.prepare(`INSERT INTO friends (id,line_user_id,display_name) VALUES ('unlinked','U3','Unlinked')`).run();
    const insert = sqlite.prepare(`INSERT INTO mileage_ledger
      (id,program_id,beneficiary_user_id,beneficiary_friend_id,entry_type,status,amount,
       reason,source,idempotency_key,occurred_at,created_at)
      VALUES (?, 'default', ?, ?, ?, ?, ?, 'fixture','test', ?, '2026-08-01', '2026-08-01')`);
    const rows = [
      ['grant','user-1','friend-1','grant','available',100],
      ['legacy',null,'friend-2','grant','available',40],
      ['user-only','user-1',null,'grant','available',20],
      ['pending','user-1','friend-1','grant','pending',30],
      ['void','user-1','friend-1','grant','void',50],
      ['spend','user-1','friend-1','spend','available',-10],
      ['reversal','user-1','friend-1','reversal','available',-5],
      ['expiration','user-1','friend-1','expiration','available',-8],
      ['adjustment','user-1','friend-1','adjustment','available',3],
      ['other',null,'unlinked','grant','available',7],
    ];
    for (const row of rows) insert.run(...row, row[0]);
    for (const friend of ['friend-1','friend-2']) {
      expect(await getMileageSummaryForFriend(db, friend)).toMatchObject({
        available:140, pending:30, lifetimeEarned:240, spent:10,
      });
    }
    expect(await getMileageSummaryForFriend(db,'unlinked')).toMatchObject({available:7,pending:0});
    expect(await getMileageSummaryForFriend(db,'missing')).toMatchObject({available:0,pending:0});
    sqlite.prepare(`UPDATE mileage_ledger SET status='available' WHERE id='pending'`).run();
    expect((await getMileageSummaryForFriend(db,'friend-1')).available).toBe(170);
    sqlite.prepare(`UPDATE mileage_ledger SET status='void' WHERE id='grant'`).run();
    expect((await getMileageSummaryForFriend(db,'friend-1')).available).toBe(70);
    sqlite.prepare(`UPDATE friends SET user_id=NULL WHERE id='friend-2'`).run();
    expect((await getMileageSummaryForFriend(db,'friend-1')).available).toBe(30);
    expect((await getMileageSummaryForFriend(db,'friend-2')).available).toBe(40);
  });

  it('enforces the message daily cap across two LINE accounts for one user', async () => {
    for (let index = 0; index < 6; index += 1) {
      await applyMileageRulesForEvent(db, {
        eventType: 'message_received',
        source: 'line',
        sourceEventId: `message-${index}`,
        friendId: index % 2 === 0 ? 'friend-1' : 'friend-2',
        occurredAt: `2026-08-09T10:0${index}:00.000+09:00`,
      });
    }
    const queue = await processPendingMileageEvents(db, { now: '2026-08-10T10:10:00.000+09:00' });

    const summary = await getMileageSummaryForFriend(db, 'friend-1');
    expect(summary.available).toBe(5);
    expect(queue).toMatchObject({ processed: 6, granted: 5, failed: 0 });
    expect(sqlite.prepare(`SELECT COUNT(*) AS count FROM engagement_events`).get()).toEqual({ count: 6 });
    expect(sqlite.prepare(`SELECT COUNT(*) AS count FROM mileage_ledger`).get()).toEqual({ count: 5 });
  });

  it('awards the same tracked link once per day and the same form once overall', async () => {
    for (const id of ['click-1', 'click-2']) {
      await applyMileageRulesForEvent(db, {
        eventType: 'link_clicked', source: 'tracked_link', sourceEventId: id,
        friendId: 'friend-1', subjectKey: 'link-1', occurredAt: '2026-08-09T12:00:00.000+09:00',
      });
    }
    for (const id of ['form-1', 'form-2']) {
      await applyMileageRulesForEvent(db, {
        eventType: 'form_submitted', source: 'form', sourceEventId: id,
        friendId: 'friend-2', subjectKey: 'form-A', occurredAt: `2026-08-${id === 'form-1' ? '09' : '10'}T12:00:00.000+09:00`,
      });
    }
    await processPendingMileageEvents(db, { now: '2026-08-10T13:00:00.000+09:00' });

    const summary = await getMileageSummaryForFriend(db, 'friend-2');
    expect(summary.available).toBe(12);
    expect(sqlite.prepare(`SELECT COUNT(*) AS count FROM engagement_events`).get()).toEqual({ count: 4 });
    expect(sqlite.prepare(`SELECT COUNT(*) AS count FROM mileage_ledger`).get()).toEqual({ count: 2 });
  });

  it('builds one cross-account ranking row and respects edited rule amounts', async () => {
    await updateMileageRule(db, 'builtin-booking-created', { amount: 25 });
    await applyMileageRulesForEvent(db, {
      eventType: 'message_received', source: 'line', sourceEventId: 'message-1',
      friendId: 'friend-1', occurredAt: '2026-08-09T10:00:00.000+09:00',
    });
    await applyMileageRulesForEvent(db, {
      eventType: 'booking_created', source: 'booking', sourceEventId: 'booking-1',
      friendId: 'friend-2', occurredAt: '2026-08-09T11:00:00.000+09:00',
    });
    await processPendingMileageEvents(db, { now: '2026-08-10T12:00:00.000+09:00' });

    const overview = await getMileageAdminOverview(db);
    const member = overview.members.find((item) => item.identityKey === 'user:user-1');
    expect(member).toMatchObject({
      available: 26,
      accountCount: 2,
      actionCount: 2,
      messageCount: 1,
      bookingCount: 1,
    });
    expect(member?.accountNames).toEqual(expect.arrayContaining(['公式A', '公式B']));

    const selfInsights = await getMileageSelfInsights(db, 'friend-1');
    expect(selfInsights).toMatchObject({
      accountCount: 2,
      rewardedActions: 2,
      referralMiles: 0,
      qualityReferralCount: 0,
      lastEarnedAt: '2026-08-09T11:00:00.000+09:00',
    });
  });

  it('shows only incomplete webinar mileage opportunities for the current LINE account', async () => {
    sqlite.prepare(`UPDATE line_accounts SET liff_id = '2000000000-TestLiff' WHERE id = 'account-1'`).run();
    sqlite.prepare(
      `INSERT INTO webinars
         (id, account_id, title, slug, status, duration_seconds, schedule_json,
          cta_json, created_at, updated_at)
       VALUES ('webinar-1', 'account-1', 'AI活用ウェビナー', 'ai-webinar', 'active',
               1263, '[]', '{"label":"詳しく見る","url":"https://example.com"}',
               '2026-08-01T10:00:00.000+09:00', '2026-08-09T10:00:00.000+09:00'),
              ('webinar-other', 'account-2', '別アカウント配信', 'other-webinar', 'active',
               1263, '[]', NULL,
               '2026-08-01T10:00:00.000+09:00', '2026-08-09T11:00:00.000+09:00')`,
    ).run();

    const fresh = await getMileageEarningOpportunitiesForFriend(db, 'friend-1', {
      now: '2026-08-10T10:00:00.000+09:00',
    });
    const freshWebinar = fresh.find((item) => item.type === 'webinar');
    const registeredAccount = fresh.find((item) => item.id === 'friend-add:account-1');
    expect(fresh).toHaveLength(2);
    expect(registeredAccount).toMatchObject({
      completed: true,
      mileageStatus: 'waiting',
      ctaLabel: '登録済み',
    });
    expect(freshWebinar).toMatchObject({
      id: 'webinar:webinar-1',
      rewardMiles: 55,
      nextRewardMiles: 5,
      progressPercent: 0,
      ctaLabel: '今すぐ参加する',
    });
    expect(freshWebinar?.description).toContain('5分視聴');
    expect(freshWebinar?.url).toContain('2000000000-TestLiff');

    sqlite.prepare(
      `INSERT INTO webinar_viewers
         (id, webinar_id, friend_id, session_start_at, joined_at, last_position_seconds)
       VALUES ('viewer-1', 'webinar-1', 'friend-1', 1,
               '2026-08-10T10:00:00.000+09:00', 400)`,
    ).run();
    const inProgress = await getMileageEarningOpportunitiesForFriend(db, 'friend-1');
    const inProgressWebinar = inProgress.find((item) => item.type === 'webinar');
    expect(inProgressWebinar).toMatchObject({
      rewardMiles: 50,
      nextRewardMiles: 10,
      ctaLabel: '続きから参加する',
    });
    expect(inProgressWebinar?.description).toContain('続きからあと約9分');

    sqlite.prepare(
      `UPDATE webinar_viewers
          SET last_position_seconds = 1263,
              cta_clicked_at = '2026-08-10T10:20:00.000+09:00'
        WHERE id = 'viewer-1'`,
    ).run();
    const completed = await getMileageEarningOpportunitiesForFriend(db, 'friend-1');
    expect(completed.filter((item) => item.type === 'webinar')).toEqual([]);
    expect(completed.filter((item) => item.type === 'friend_add')).toHaveLength(1);
  });

  it('shows one friend-add mileage mission for each active unregistered LINE account', async () => {
    sqlite.prepare(
      `INSERT INTO line_accounts
         (id, channel_id, name, channel_access_token, channel_secret, liff_id, display_order)
       VALUES ('account-3', 'channel-3', '公式C', 'token', 'secret',
               '2000000000-FriendC', 3)`,
    ).run();

    const opportunities = await getMileageEarningOpportunitiesForFriend(db, 'friend-1');
    expect(opportunities).toHaveLength(1);
    expect(opportunities[0]).toMatchObject({
      id: 'friend-add:account-3',
      type: 'friend_add',
      title: '公式Cを友だち追加',
      rewardMiles: 5,
      nextRewardMiles: 5,
      progressPercent: 0,
      ctaLabel: '友だち追加する',
    });
    expect(opportunities[0].description).toContain('4アカウント分のマイルを合算');
    expect(opportunities[0].url).toContain('2000000000-FriendC');

    sqlite.prepare(
      `INSERT INTO friends
         (id, line_user_id, display_name, user_id, line_account_id, is_following)
       VALUES ('friend-3', 'U3', 'ユーザーC', 'user-1', 'account-3', 1)`,
    ).run();
    const registered = await getMileageEarningOpportunitiesForFriend(db, 'friend-1');
    expect(registered).toHaveLength(1);
    expect(registered[0]).toMatchObject({
      id: 'friend-add:account-3',
      completed: true,
      mileageStatus: 'waiting',
      creditedMiles: 0,
      ctaLabel: '登録済み',
    });

    await applyMileageRulesForEvent(db, {
      eventType: 'friend_registered',
      source: 'line_relationship',
      sourceEventId: 'friend-3:friend_registered:2026-08-10T10:00:00.000+09:00',
      friendId: 'friend-3',
      occurredAt: '2026-08-10T10:00:00.000+09:00',
    });
    await processPendingMileageEvents(db, { now: '2026-08-10T10:05:00.000+09:00' });
    const credited = await getMileageEarningOpportunitiesForFriend(db, 'friend-1');
    expect(credited[0]).toMatchObject({
      completed: true,
      mileageStatus: 'credited',
      creditedMiles: 5,
    });
    expect(credited[0].description).toContain('+5 mile 加算済み');
  });

  it('keeps ingestion asynchronous and applies a configured tag reward and tier multiplier', async () => {
    sqlite.prepare(
      `INSERT INTO tags
         (id, name, color, mileage_reward, mileage_multiplier_bps, mileage_multiplier_priority)
       VALUES ('tier-gold', 'Gold会員', '#F59E0B', 20, 15000, 10)`,
    ).run();
    await addTagToFriend(db, 'friend-1', 'tier-gold');
    await applyMileageRulesForEvent(db, {
      eventType: 'form_submitted', source: 'form', sourceEventId: 'form-tier',
      friendId: 'friend-2', subjectKey: 'form-tier', occurredAt: '2026-08-10T10:00:00.000+09:00',
    });

    expect((await getMileageSummaryForFriend(db, 'friend-1')).available).toBe(0);
    const queue = await processPendingMileageEvents(db, { now: '2026-08-10T10:05:00.000+09:00' });
    expect(queue).toMatchObject({ processed: 2, granted: 2, failed: 0 });
    expect((await getMileageSummaryForFriend(db, 'friend-1')).available).toBe(35);

    const formLedger = sqlite.prepare(
      `SELECT amount, json_extract(metadata, '$.baseAmount') AS base_amount,
              json_extract(metadata, '$.multiplierBps') AS multiplier_bps
         FROM mileage_ledger WHERE source_event_id = 'form-tier'`,
    ).get();
    expect(formLedger).toEqual({ amount: 15, base_amount: 10, multiplier_bps: 15000 });
  });

  it('rewards registration and continuous following once without tier multiplication', async () => {
    sqlite.prepare(
      `UPDATE friends
          SET is_following = 1,
              first_followed_at = '2026-05-01T10:00:00.000+09:00',
              current_follow_started_at = '2026-05-01T10:00:00.000+09:00',
              last_followed_at = '2026-05-01T10:00:00.000+09:00'
        WHERE id = 'friend-1'`,
    ).run();
    sqlite.prepare(
      `INSERT INTO tags
         (id, name, color, mileage_multiplier_bps, mileage_multiplier_priority)
       VALUES ('tier-loyalty', '特別会員', '#84CC16', 15000, 20)`,
    ).run();
    await addTagToFriend(db, 'friend-1', 'tier-loyalty');

    const first = await enqueueFollowingMileageMilestones(db, {
      now: '2026-08-10T10:00:00.000+09:00',
      limitPerMilestone: 100,
    });
    expect(first).toMatchObject({ eventsCreated: 4, queued: 4 });
    await processPendingMileageEvents(db, { now: '2026-08-10T10:05:00.000+09:00' });
    expect((await getMileageSummaryForFriend(db, 'friend-1')).available).toBe(85);

    const repeated = await enqueueFollowingMileageMilestones(db, {
      now: '2026-08-10T10:10:00.000+09:00',
      limitPerMilestone: 100,
    });
    expect(repeated).toMatchObject({ eventsCreated: 0, queued: 0 });
    await processPendingMileageEvents(db, { now: '2026-08-10T10:15:00.000+09:00' });
    expect((await getMileageSummaryForFriend(db, 'friend-1')).available).toBe(85);

    const overview = await getMileageAdminOverview(db);
    expect(overview.members.find((item) => item.identityKey === 'user:user-1')).toMatchObject({
      unfollowCount: 0,
    });
  });

  it('skips friends flagged do_not_contact in metadata, even while still following', async () => {
    sqlite.prepare(
      `UPDATE friends
          SET is_following = 1,
              first_followed_at = '2026-05-01T10:00:00.000+09:00',
              current_follow_started_at = '2026-05-01T10:00:00.000+09:00',
              last_followed_at = '2026-05-01T10:00:00.000+09:00',
              metadata = '{"do_not_contact": true}'
        WHERE id = 'friend-1'`,
    ).run();

    const result = await enqueueFollowingMileageMilestones(db, {
      now: '2026-08-10T10:00:00.000+09:00',
      limitPerMilestone: 100,
    });
    expect(result).toMatchObject({ eventsCreated: 0, queued: 0 });
    expect((await getMileageSummaryForFriend(db, 'friend-1')).available).toBe(0);
  });

  describe('metadata.do_not_contact on follow milestones', () => {
    const FOLLOWED_AT = '2026-05-01T10:00:00.000+09:00';
    const follow = (id: string, metadata: string) => sqlite.prepare(
      `UPDATE friends
          SET is_following = 1, first_followed_at = ?, current_follow_started_at = ?,
              last_followed_at = ?, metadata = ?
        WHERE id = ?`,
    ).run(FOLLOWED_AT, FOLLOWED_AT, FOLLOWED_AT, metadata, id);
    const milestoneCount = (id: string) => (sqlite.prepare(
      `SELECT COUNT(*) AS n FROM engagement_events
        WHERE actor_friend_id = ? AND source = 'line_relationship'`,
    ).get(id) as { n: number }).n;
    const run = () => enqueueFollowingMileageMilestones(db, {
      now: '2026-08-10T10:00:00.000+09:00',
      limitPerMilestone: 100,
    });

    it.each([
      ['JSON true', '{"do_not_contact": true}'],
      ['number 1', '{"do_not_contact": 1}'],
      ['string "true"', '{"do_not_contact": "true"}'],
      ['string "TRUE" with whitespace', '{"do_not_contact": " TRUE "}'],
      ['string "1"', '{"do_not_contact": "1"}'],
      ['number 1.0', '{"do_not_contact": 1.0}'],
      ['number 1e0', '{"do_not_contact": 1e0}'],
      ['string "TRUE" wrapped in tab/newline', '{"do_not_contact": "\\tTRUE\\n"}'],
      ['string "1" wrapped in CR/LF/tab/space', '{"do_not_contact": "\\r\\n\\t 1 \\t\\r\\n"}'],
    ])('suppresses milestones when the flag is %s', async (_label, metadata) => {
      follow('friend-1', metadata);
      expect(await run()).toMatchObject({ eventsCreated: 0, queued: 0 });
      expect(milestoneCount('friend-1')).toBe(0);
    });

    it.each([
      ['empty object', '{}'],
      ['JSON false', '{"do_not_contact": false}'],
      ['number 0', '{"do_not_contact": 0}'],
      ['JSON null', '{"do_not_contact": null}'],
      ['string "false"', '{"do_not_contact": "false"}'],
      ['string "0"', '{"do_not_contact": "0"}'],
      ['empty string', '{"do_not_contact": ""}'],
      ['whitespace-only string', '{"do_not_contact": "\\t\\n "}'],
      ['number 0.0', '{"do_not_contact": 0.0}'],
      ['number 2', '{"do_not_contact": 2}'],
      ['number 1.5', '{"do_not_contact": 1.5}'],
      ['string "true" with inner whitespace', '{"do_not_contact": "tr\\tue"}'],
      ['array value', '{"do_not_contact": [1]}'],
      ['object value', '{"do_not_contact": {"a": true}}'],
      ['non-object JSON', '[1, 2]'],
      ['empty text', ''],
      ['malformed JSON', '{"do_not_contact": tru'],
    ])('keeps milestones when metadata is %s', async (_label, metadata) => {
      follow('friend-1', metadata);
      const result = await run();
      // registered + 7d + 30d + 90d are due 101 days after the follow.
      expect(result).toMatchObject({ eventsCreated: 4, queued: 4 });
      expect(milestoneCount('friend-1')).toBe(4);
    });

    it('does not let one friend with malformed metadata stop the job for others', async () => {
      follow('friend-1', '{not json');
      follow('friend-2', '{"do_not_contact": true}');
      sqlite.prepare(
        `INSERT INTO friends (id, line_user_id, display_name, line_account_id)
         VALUES ('friend-3', 'U3', 'ユーザーC', 'account-1')`,
      ).run();
      follow('friend-3', '{"note": "ok"}');

      const result = await run();
      expect(result).toMatchObject({ eventsCreated: 8, queued: 8 });
      expect(milestoneCount('friend-1')).toBe(4);
      expect(milestoneCount('friend-2')).toBe(0);
      expect(milestoneCount('friend-3')).toBe(4);
    });

    it('does not queue an existing, never-queued milestone once the friend opts out', async () => {
      follow('friend-1', '{}');
      follow('friend-2', '{}');
      expect(await run()).toMatchObject({ eventsCreated: 8, queued: 8 });
      // Simulate a run that wrote the events but died before queueing them.
      sqlite.prepare(`DELETE FROM mileage_event_queue`).run();
      follow('friend-1', '{"do_not_contact": true}');

      expect(await run()).toMatchObject({ eventsCreated: 0, queued: 4 });
      const queuedFor = (id: string) => (sqlite.prepare(
        `SELECT COUNT(*) AS n FROM mileage_event_queue q
           JOIN engagement_events ee ON ee.id = q.engagement_event_id
          WHERE ee.actor_friend_id = ?`,
      ).get(id) as { n: number }).n;
      expect(queuedFor('friend-1')).toBe(0);
      expect(queuedFor('friend-2')).toBe(4);
      await processPendingMileageEvents(db);
      expect((await getMileageSummaryForFriend(db, 'friend-1')).available).toBe(0);

      // Clearing the flag lets the held milestones through on the next run.
      follow('friend-1', '{"do_not_contact": false}');
      expect(await run()).toMatchObject({ eventsCreated: 0, queued: 4 });
      expect(queuedFor('friend-1')).toBe(4);
    });
  });

  it('resets the continuous-follow streak after a block and preserves earned miles', async () => {
    sqlite.prepare(
      `UPDATE friends
          SET is_following = 1,
              first_followed_at = '2026-07-01T10:00:00.000+09:00',
              current_follow_started_at = '2026-07-01T10:00:00.000+09:00',
              last_followed_at = '2026-07-01T10:00:00.000+09:00'
        WHERE id = 'friend-1'`,
    ).run();
    await enqueueFollowingMileageMilestones(db, {
      now: '2026-08-10T10:00:00.000+09:00',
      limitPerMilestone: 100,
    });
    await processPendingMileageEvents(db, { now: '2026-08-10T10:05:00.000+09:00' });
    expect((await getMileageSummaryForFriend(db, 'friend-1')).available).toBe(35);

    await updateFriendFollowStatus(db, 'U1', false);
    await updateFriendFollowStatus(db, 'U1', true);
    const relationship = sqlite.prepare(
      `SELECT is_following, current_follow_started_at, unfollow_count
         FROM friends WHERE id = 'friend-1'`,
    ).get() as { is_following: number; current_follow_started_at: string | null; unfollow_count: number };
    expect(relationship.is_following).toBe(1);
    expect(relationship.current_follow_started_at).not.toBe('2026-07-01T10:00:00.000+09:00');
    expect(relationship.unfollow_count).toBe(1);

    const immediatelyAfter = await enqueueFollowingMileageMilestones(db, {
      now: '2026-08-10T10:10:00.000+09:00',
      limitPerMilestone: 100,
    });
    expect(immediatelyAfter.eventsCreated).toBe(0);
    expect((await getMileageSummaryForFriend(db, 'friend-1')).available).toBe(35);
  });

  it('rewards the introducer for referred booking, viewing, purchase, and tag quality', async () => {
    sqlite.prepare(`INSERT INTO users (id, display_name) VALUES ('user-referrer', '紹介者')`).run();
    sqlite.prepare(
      `INSERT INTO friends
         (id, line_user_id, display_name, user_id, line_account_id, created_at, updated_at)
       VALUES ('friend-referrer', 'U-REFERRER', '紹介者', 'user-referrer', 'account-1',
               '2026-07-01T10:00:00.000+09:00', '2026-07-01T10:00:00.000+09:00')`,
    ).run();
    sqlite.prepare(
      `UPDATE friends
          SET created_at = '2026-08-01T10:00:00.000+09:00',
              updated_at = '2026-08-01T10:00:00.000+09:00'
        WHERE id = 'friend-1'`,
    ).run();
    sqlite.prepare(
      `INSERT INTO affiliates (id, name, code, friend_id)
       VALUES ('affiliate-referrer', '紹介者', 'REFERRER', 'friend-referrer')`,
    ).run();
    sqlite.prepare(
      `INSERT INTO affiliate_links
         (id, affiliate_id, ref_code, is_active, created_at)
       VALUES ('affiliate-link-referrer', 'affiliate-referrer', 'GOODREF', 1,
               '2026-08-01T09:59:00.000+09:00')`,
    ).run();
    sqlite.prepare(
      `INSERT INTO ref_tracking (id, ref_code, friend_id, created_at)
       VALUES ('ref-touch', 'GOODREF', 'friend-1', '2026-08-01T10:00:01.000+09:00')`,
    ).run();

    for (const sourceEventId of ['booking-quality-1', 'booking-quality-2']) {
      await applyMileageRulesForEvent(db, {
        eventType: 'booking_created', source: 'booking', sourceEventId,
        friendId: 'friend-1', occurredAt: '2026-08-05T10:00:00.000+09:00',
      });
    }
    for (const sourceEventId of ['watch-quality-1', 'watch-quality-2']) {
      await applyMileageRulesForEvent(db, {
        eventType: 'webinar_completed', source: 'webinar', sourceEventId,
        friendId: 'friend-1', subjectKey: 'webinar-quality',
        occurredAt: '2026-08-06T10:00:00.000+09:00',
      });
    }
    for (const sourceEventId of ['purchase-quality-1', 'purchase-quality-2']) {
      await applyMileageRulesForEvent(db, {
        eventType: 'purchase_completed', source: 'stripe', sourceEventId,
        friendId: 'friend-1', subjectKey: sourceEventId,
        occurredAt: '2026-08-07T10:00:00.000+09:00',
      });
    }
    sqlite.prepare(
      `INSERT INTO tags
         (id, name, color, mileage_reward, referral_mileage_reward)
       VALUES ('seminar-attended', 'セミナー参加', '#10B981', 10, 0)`,
    ).run();
    await addTagToFriend(db, 'friend-1', 'seminar-attended');

    await processPendingMileageEvents(db, {
      now: '2026-08-10T10:00:00.000+09:00',
      limit: 100,
    });
    expect((await getMileageSummaryForFriend(db, 'friend-referrer')).available).toBe(180);

    sqlite.prepare(
      `UPDATE tags SET referral_mileage_reward = 25 WHERE id = 'seminar-attended'`,
    ).run();
    expect(await enqueueHistoricTagMileage(db, 'seminar-attended')).toBeGreaterThan(0);
    await processPendingMileageEvents(db, {
      now: '2026-08-10T10:05:00.000+09:00',
      limit: 100,
    });
    const referrerSummary = await getMileageSummaryForFriend(db, 'friend-referrer');
    expect(referrerSummary.available).toBe(205);

    const referralEntries = sqlite.prepare(
      `SELECT amount, source, json_extract(metadata, '$.referredFriendId') AS referred_friend_id
         FROM mileage_ledger
        WHERE beneficiary_friend_id = 'friend-referrer'
        ORDER BY amount`,
    ).all();
    expect(referralEntries).toEqual([
      { amount: 25, source: 'tag_referral', referred_friend_id: 'friend-1' },
      { amount: 30, source: 'webinar', referred_friend_id: 'friend-1' },
      { amount: 50, source: 'booking', referred_friend_id: 'friend-1' },
      { amount: 100, source: 'stripe', referred_friend_id: 'friend-1' },
    ]);

    const overview = await getMileageAdminOverview(db);
    expect(overview.members.find((item) => item.identityKey === 'user:user-referrer')).toMatchObject({
      referralMiles: 205,
      qualityReferralCount: 1,
    });
    expect(await getMileageSelfInsights(db, 'friend-referrer')).toMatchObject({
      accountCount: 1,
      rewardedActions: 4,
      referralMiles: 205,
      qualityReferralCount: 1,
    });
  });

  function seedReferrer(referrerUserId: string | null): void {
    if (referrerUserId) {
      sqlite.prepare(`INSERT INTO users (id, display_name) VALUES (?, '紹介者')`).run(referrerUserId);
    }
    sqlite.prepare(
      `INSERT INTO friends
         (id, line_user_id, display_name, user_id, line_account_id, created_at, updated_at)
       VALUES ('friend-referrer', 'U-REFERRER', '紹介者', ?, 'account-1',
               '2026-07-01T10:00:00.000+09:00', '2026-07-01T10:00:00.000+09:00')`,
    ).run(referrerUserId);
    sqlite.prepare(
      `UPDATE friends SET created_at = '2026-08-01T10:00:00.000+09:00' WHERE id = 'friend-1'`,
    ).run();
    sqlite.prepare(
      `INSERT INTO affiliates (id, name, code, friend_id)
       VALUES ('affiliate-referrer', '紹介者', 'REFERRER', 'friend-referrer')`,
    ).run();
    sqlite.prepare(
      `INSERT INTO affiliate_links (id, affiliate_id, ref_code, is_active, created_at)
       VALUES ('affiliate-link-referrer', 'affiliate-referrer', 'GOODREF', 1, '2026-08-01')`,
    ).run();
    sqlite.prepare(
      `INSERT INTO ref_tracking (id, ref_code, friend_id, created_at)
       VALUES ('ref-touch', 'GOODREF', 'friend-1', '2026-08-01T10:00:01.000+09:00')`,
    ).run();
  }

  it.each([null, 'user-referrer'])('keeps referral miles out of the actor wallet when referrer user_id is %s', async (referrerUserId) => {
    seedReferrer(referrerUserId);

    for (const sourceEventId of ['booking-1', 'booking-2']) {
      await applyMileageRulesForEvent(db, {
        eventType: 'booking_created', source: 'booking', sourceEventId,
        friendId: 'friend-1', occurredAt: '2026-08-05T10:00:00.000+09:00',
      });
    }
    await processPendingMileageEvents(db, { now: '2026-08-10T10:00:00.000+09:00' });

    // Two actor actions earn 20 each; the separate 50-mile referral bonus
    // belongs only to the introducer, including before UUID linking.
    expect((await getMileageSummaryForFriend(db, 'friend-1')).available).toBe(40);
    expect((await getMileageSummaryForFriend(db, 'friend-2')).available).toBe(40);
    expect((await getMileageSummaryForFriend(db, 'friend-referrer')).available).toBe(50);
    const identity = referrerUserId ? `user:${referrerUserId}` : 'friend:friend-referrer';
    expect(sqlite.prepare(
      `SELECT beneficiary_friend_id, beneficiary_user_id, amount, idempotency_key
         FROM mileage_ledger WHERE mileage_rule_id = 'builtin-referral-booking-created'`,
    ).all()).toEqual([{
      beneficiary_friend_id: 'friend-referrer', beneficiary_user_id: referrerUserId, amount: 50,
      idempotency_key: `rule:builtin-referral-booking-created:referrer:${identity}:referred:user:user-1`,
    }]);

    const overview = await getMileageAdminOverview(db);
    expect(overview.members.find((member) => member.identityKey === 'user:user-1')?.available).toBe(40);
    expect(overview.members.find((member) => member.identityKey === identity)?.available).toBe(50);
  });

  it.each([false, true])('does not repay a legacy unlinked-referrer grant after linking=%s', async (linkReferrer) => {
    seedReferrer(null);
    const legacy = await postMileageEntry(db, {
      beneficiaryFriendId: 'friend-referrer', beneficiaryUserId: 'user-1',
      mileageRuleId: 'builtin-referral-booking-created', entryType: 'grant', amount: 50,
      reason: 'Legacy referral bonus', source: 'booking', sourceEventId: 'legacy-booking',
      idempotencyKey: 'rule:builtin-referral-booking-created:referrer:user:user-1:referred:user:user-1',
      metadata: { ruleId: 'builtin-referral-booking-created', eventType: 'booking_created',
        beneficiaryType: 'referrer', referredFriendId: 'friend-1', referredUserId: 'user-1' },
      occurredAt: '2026-08-04T10:00:00.000+09:00',
    });
    if (linkReferrer) {
      sqlite.prepare(`INSERT INTO users (id, display_name) VALUES ('user-referrer', '紹介者')`).run();
      sqlite.prepare(`UPDATE friends SET user_id = 'user-referrer' WHERE id = 'friend-referrer'`).run();
    }
    await applyMileageRulesForEvent(db, {
      eventType: 'booking_created', source: 'booking', sourceEventId: 'new-booking',
      friendId: 'friend-1', occurredAt: '2026-08-05T10:00:00.000+09:00',
    });
    await processPendingMileageEvents(db, { now: '2026-08-10T10:00:00.000+09:00' });

    // Preserve immutable historical entries for a separate audited correction;
    // changing the recipient identity must not grant the same bonus again.
    expect(sqlite.prepare(
      `SELECT * FROM mileage_ledger WHERE mileage_rule_id = 'builtin-referral-booking-created'`,
    ).all()).toEqual([legacy]);
    expect((await getMileageSummaryForFriend(db, 'friend-referrer')).available).toBe(50);
  });

  it('keeps a friend-scoped referral bonus unique after the introducer links a UUID', async () => {
    seedReferrer(null);
    const book = async (sourceEventId: string) => {
      await applyMileageRulesForEvent(db, {
        eventType: 'booking_created', source: 'booking', sourceEventId,
        friendId: 'friend-1', occurredAt: '2026-08-05T10:00:00.000+09:00',
      });
      await processPendingMileageEvents(db, { now: '2026-08-10T10:00:00.000+09:00' });
    };
    await book('before-link');
    const firstGrant = sqlite.prepare(
      `SELECT * FROM mileage_ledger WHERE mileage_rule_id = 'builtin-referral-booking-created'`,
    ).get();
    sqlite.prepare(`INSERT INTO users (id, display_name) VALUES ('user-referrer', '紹介者')`).run();
    sqlite.prepare(`UPDATE friends SET user_id = 'user-referrer' WHERE id = 'friend-referrer'`).run();
    await book('after-link');

    expect(sqlite.prepare(
      `SELECT * FROM mileage_ledger WHERE mileage_rule_id = 'builtin-referral-booking-created'`,
    ).all()).toEqual([firstGrant]);
    expect((await getMileageSummaryForFriend(db, 'friend-referrer')).available).toBe(50);
    expect((await getMileageSummaryForFriend(db, 'friend-1')).available).toBe(40);
  });

  it.each([
    [null, 'friend-1'], [null, 'friend-2'],
    ['user-referrer', 'friend-1'], ['user-referrer', 'friend-2'],
  ] as const)('keeps one referral bonus after actor linking: referrer=%s next friend=%s', async (referrerUserId, nextFriendId) => {
    seedReferrer(referrerUserId);
    sqlite.prepare(`UPDATE friends SET user_id = NULL WHERE id = 'friend-1'`).run();
    const book = async (sourceEventId: string, friendId: string) => {
      await applyMileageRulesForEvent(db, {
        eventType: 'booking_created', source: 'booking', sourceEventId, friendId,
        occurredAt: '2026-08-05T10:00:00.000+09:00',
      });
      await processPendingMileageEvents(db, { now: '2026-08-10T10:00:00.000+09:00' });
    };
    await book('before-actor-link', 'friend-1');
    const firstGrant = sqlite.prepare(
      `SELECT * FROM mileage_ledger WHERE mileage_rule_id = 'builtin-referral-booking-created'`,
    ).get();
    sqlite.prepare(`UPDATE friends SET user_id = 'user-1' WHERE id = 'friend-1'`).run();
    await book('after-actor-link', nextFriendId);

    expect(sqlite.prepare(
      `SELECT * FROM mileage_ledger WHERE mileage_rule_id = 'builtin-referral-booking-created'`,
    ).all()).toEqual([firstGrant]);
    expect((await getMileageSummaryForFriend(db, 'friend-referrer')).available).toBe(50);
  });

  it('keeps the referral bonus unique when both people link UUIDs', async () => {
    seedReferrer(null);
    sqlite.prepare(`UPDATE friends SET user_id = NULL WHERE id = 'friend-1'`).run();
    for (const phase of ['before', 'after']) {
      if (phase === 'after') {
        sqlite.prepare(`INSERT INTO users (id, display_name) VALUES ('user-referrer', '紹介者')`).run();
        sqlite.prepare(`UPDATE friends SET user_id = 'user-referrer' WHERE id = 'friend-referrer'`).run();
        sqlite.prepare(`UPDATE friends SET user_id = 'user-1' WHERE id = 'friend-1'`).run();
      }
      await applyMileageRulesForEvent(db, {
        eventType: 'booking_created', source: 'booking', sourceEventId: `both-link-${phase}`,
        friendId: 'friend-1', occurredAt: '2026-08-05T10:00:00.000+09:00',
      });
      await processPendingMileageEvents(db, { now: '2026-08-10T10:00:00.000+09:00' });
    }
    expect((await getMileageSummaryForFriend(db, 'friend-referrer')).available).toBe(50);
    expect(sqlite.prepare(
      `SELECT COUNT(*) AS count FROM mileage_ledger WHERE mileage_rule_id = 'builtin-referral-booking-created'`,
    ).get()).toEqual({ count: 1 });
  });

  it('keeps per-person subject bonuses unique through linking while allowing another subject', async () => {
    seedReferrer('user-referrer');
    sqlite.prepare(`UPDATE friends SET user_id = NULL WHERE id = 'friend-1'`).run();
    await updateMileageRule(db, 'builtin-referral-booking-created', {
      conditions: { beneficiary: 'referrer', uniquePerReferredFriendPerSubject: true },
    });
    for (const [sourceEventId, subjectKey] of [
      ['before-link-subject', 'subject:one'],
      ['after-link-same-subject', 'subject:one'],
      ['after-link-new-subject', 'subject:two'],
    ] as const) {
      if (sourceEventId !== 'before-link-subject') {
        sqlite.prepare(`UPDATE friends SET user_id = 'user-1' WHERE id = 'friend-1'`).run();
      }
      await applyMileageRulesForEvent(db, {
        eventType: 'booking_created', source: 'booking', sourceEventId,
        friendId: 'friend-1', subjectKey, occurredAt: '2026-08-05T10:00:00.000+09:00',
      });
      await processPendingMileageEvents(db, { now: '2026-08-10T10:00:00.000+09:00' });
    }
    expect((await getMileageSummaryForFriend(db, 'friend-referrer')).available).toBe(100);
    expect(sqlite.prepare(
      `SELECT COUNT(*) AS count FROM mileage_ledger WHERE mileage_rule_id = 'builtin-referral-booking-created'`,
    ).get()).toEqual({ count: 2 });
  });

  it('reuses the original grant when the introducer switches to a linked LINE account', async () => {
    seedReferrer(null);
    for (const phase of ['before', 'after']) {
      if (phase === 'after') {
        sqlite.prepare(`INSERT INTO users (id, display_name) VALUES ('user-referrer', '紹介者')`).run();
        sqlite.prepare(`UPDATE friends SET user_id = 'user-referrer' WHERE id = 'friend-referrer'`).run();
        sqlite.prepare(`INSERT INTO friends (id, line_user_id, user_id, line_account_id)
                        VALUES ('friend-referrer-2', 'U-REFERRER-2', 'user-referrer', 'account-2')`).run();
        sqlite.prepare(`UPDATE affiliates SET friend_id = 'friend-referrer-2' WHERE id = 'affiliate-referrer'`).run();
      }
      await applyMileageRulesForEvent(db, {
        eventType: 'booking_created', source: 'booking', sourceEventId: `referrer-account-${phase}`,
        friendId: 'friend-1', occurredAt: '2026-08-05T10:00:00.000+09:00',
      });
      await processPendingMileageEvents(db, { now: '2026-08-10T10:00:00.000+09:00' });
    }
    expect((await getMileageSummaryForFriend(db, 'friend-referrer-2')).available).toBe(50);
    expect(sqlite.prepare(
      `SELECT beneficiary_friend_id FROM mileage_ledger WHERE mileage_rule_id = 'builtin-referral-booking-created'`,
    ).all()).toEqual([{ beneficiary_friend_id: 'friend-referrer' }]);
  });

  it('still rewards a different unlinked referred person', async () => {
    seedReferrer('user-referrer');
    sqlite.prepare(`UPDATE friends SET user_id = NULL WHERE id = 'friend-1'`).run();
    sqlite.prepare(`INSERT INTO friends (id, line_user_id, line_account_id, created_at)
                    VALUES ('friend-other', 'U-OTHER', 'account-1', '2026-08-01T10:00:00.000+09:00')`).run();
    sqlite.prepare(`INSERT INTO ref_tracking (id, ref_code, friend_id, created_at)
                    VALUES ('ref-other', 'GOODREF', 'friend-other', '2026-08-01T10:00:01.000+09:00')`).run();
    for (const friendId of ['friend-1', 'friend-other']) {
      await applyMileageRulesForEvent(db, {
        eventType: 'booking_created', source: 'booking', sourceEventId: `different-person-${friendId}`,
        friendId, occurredAt: '2026-08-05T10:00:00.000+09:00',
      });
    }
    await processPendingMileageEvents(db, { now: '2026-08-10T10:00:00.000+09:00' });
    expect((await getMileageSummaryForFriend(db, 'friend-referrer')).available).toBe(100);
    expect(sqlite.prepare(
      `SELECT COUNT(*) AS count FROM mileage_ledger WHERE mileage_rule_id = 'builtin-referral-booking-created'`,
    ).get()).toEqual({ count: 2 });
  });

  it('can match a recorded actor UUID when its original LINE friend row no longer exists', async () => {
    seedReferrer(null);
    const legacy = await postMileageEntry(db, {
      beneficiaryFriendId: 'friend-referrer', beneficiaryUserId: null,
      mileageRuleId: 'builtin-referral-booking-created', entryType: 'grant', amount: 50,
      reason: 'Original referral bonus', source: 'booking', sourceEventId: 'old-friend-booking',
      idempotencyKey: 'rule:builtin-referral-booking-created:referrer:friend:friend-referrer:referred:user:user-1',
      metadata: { ruleId: 'builtin-referral-booking-created', beneficiaryType: 'referrer',
        referredFriendId: 'deleted-friend', referredUserId: 'user-1' },
      occurredAt: '2026-08-04T10:00:00.000+09:00',
    });
    sqlite.prepare(`INSERT INTO users (id, display_name) VALUES ('user-referrer', '紹介者')`).run();
    sqlite.prepare(`UPDATE friends SET user_id = 'user-referrer' WHERE id = 'friend-referrer'`).run();
    await applyMileageRulesForEvent(db, {
      eventType: 'booking_created', source: 'booking', sourceEventId: 'new-friend-booking',
      friendId: 'friend-1', occurredAt: '2026-08-05T10:00:00.000+09:00',
    });
    await processPendingMileageEvents(db, { now: '2026-08-10T10:00:00.000+09:00' });
    expect(sqlite.prepare(
      `SELECT * FROM mileage_ledger WHERE mileage_rule_id = 'builtin-referral-booking-created'`,
    ).all()).toEqual([legacy]);
  });

  it.each(['referrer', 'actor'])('only reuses a subject-unique bonus with valid referrer metadata: %s', async (legacyMetadata) => {
    seedReferrer(null);
    const shared = {
      beneficiaryFriendId: 'friend-referrer', mileageRuleId: 'builtin-referral-booking-created',
      entryType: 'grant' as const, amount: 50, reason: 'Subject bonus', source: 'booking',
      occurredAt: '2026-08-04T10:00:00.000+09:00',
    };
    const legacy = await postMileageEntry(db, {
      ...shared, beneficiaryUserId: 'user-1', sourceEventId: 'old-subject-event',
      idempotencyKey: 'rule:builtin-referral-booking-created:identity:user:user-1:subject:shared-subject',
      metadata: { ruleId: shared.mileageRuleId, beneficiaryType: legacyMetadata, referredUserId: 'user-1' },
    });
    const current = await postMileageEntry(db, {
      ...shared, beneficiaryUserId: null, sourceEventId: 'new-subject-event',
      idempotencyKey: 'rule:builtin-referral-booking-created:identity:friend:friend-referrer:subject:shared-subject',
      metadata: { ruleId: shared.mileageRuleId, beneficiaryType: 'referrer', referredUserId: 'user-1' },
    });
    if (legacyMetadata === 'referrer') {
      expect(current).toEqual(legacy);
      expect(sqlite.prepare(`SELECT COUNT(*) AS count FROM mileage_ledger`).get()).toEqual({ count: 1 });
    } else {
      expect(current.id).not.toBe(legacy.id);
      expect(current.beneficiary_user_id).toBeNull();
      expect(sqlite.prepare(`SELECT COUNT(*) AS count FROM mileage_ledger`).get()).toEqual({ count: 2 });
    }
  });

  it('looks up earlier referral grants by exact idempotency key', async () => {
    seedReferrer(null);
    const prepare = vi.spyOn(db, 'prepare');
    await applyMileageRulesForEvent(db, {
      eventType: 'booking_created', source: 'booking', sourceEventId: 'plan-booking',
      friendId: 'friend-1', occurredAt: '2026-08-05T10:00:00.000+09:00',
    });
    await processPendingMileageEvents(db, { now: '2026-08-10T10:00:00.000+09:00' });
    const lookups = prepare.mock.calls.map(([sql]) => sql).filter((sql) =>
      sql.includes('INSERT OR IGNORE INTO mileage_ledger') && sql.includes("'$.beneficiaryType'"));
    expect(lookups).toHaveLength(1);
    const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${lookups[0]}`)
      .all(...Array(lookups[0].split('?').length - 1).fill(null)) as { detail: string }[];
    expect(plan.map((row) => row.detail).filter((detail) => / legacy( |$)/.test(detail))).toEqual([
      expect.stringContaining('(program_id=? AND idempotency_key=?)'),
    ]);
  });

  it('rewards the referred friend again after they move to a different UUID', async () => {
    seedReferrer(null);
    for (const userId of ['user-1', 'user-other']) {
      if (userId === 'user-other') {
        sqlite.prepare(`INSERT INTO users (id, display_name) VALUES ('user-other', '別の人')`).run();
        sqlite.prepare(`UPDATE friends SET user_id = 'user-other' WHERE id = 'friend-1'`).run();
      }
      await applyMileageRulesForEvent(db, {
        eventType: 'booking_created', source: 'booking', sourceEventId: `reassigned-${userId}`,
        friendId: 'friend-1', occurredAt: '2026-08-05T10:00:00.000+09:00',
      });
      await processPendingMileageEvents(db, { now: '2026-08-10T10:00:00.000+09:00' });
    }
    expect((await getMileageSummaryForFriend(db, 'friend-referrer')).available).toBe(100);
  });

  it('does not reuse a bonus the introducer really earned under a UUID they left', async () => {
    seedReferrer(null);
    const shared = {
      beneficiaryFriendId: 'friend-referrer', mileageRuleId: 'builtin-referral-booking-created',
      entryType: 'grant' as const, amount: 50, reason: 'Subject bonus', source: 'booking',
      occurredAt: '2026-08-04T10:00:00.000+09:00',
    };
    sqlite.prepare(`INSERT INTO users (id, display_name) VALUES ('user-left', 'A'), ('user-now', 'B')`).run();
    const earned = await postMileageEntry(db, {
      ...shared, beneficiaryUserId: 'user-left', sourceEventId: 'under-a',
      idempotencyKey: 'rule:builtin-referral-booking-created:identity:user:user-left:subject:s',
      metadata: { ruleId: shared.mileageRuleId, beneficiaryType: 'referrer', referredUserId: 'user-1' },
    });
    const current = await postMileageEntry(db, {
      ...shared, beneficiaryUserId: 'user-now', sourceEventId: 'under-b',
      idempotencyKey: 'rule:builtin-referral-booking-created:identity:user:user-now:subject:s',
      metadata: { ruleId: shared.mileageRuleId, beneficiaryType: 'referrer', referredUserId: 'user-left' },
    });
    expect(current.id).not.toBe(earned.id);
    expect(current.beneficiary_user_id).toBe('user-now');
  });

  it('keeps the bonus unique after the introducer unlinks the friend row that received it', async () => {
    seedReferrer('user-referrer');
    sqlite.prepare(`UPDATE friends SET user_id = NULL WHERE id = 'friend-1'`).run();
    for (const phase of ['before', 'after']) {
      if (phase === 'after') {
        sqlite.prepare(`INSERT INTO friends (id, line_user_id, user_id, line_account_id)
                        VALUES ('friend-referrer-2', 'U-REFERRER-2', 'user-referrer', 'account-2')`).run();
        sqlite.prepare(`UPDATE affiliates SET friend_id = 'friend-referrer-2' WHERE id = 'affiliate-referrer'`).run();
        sqlite.prepare(`UPDATE friends SET user_id = NULL WHERE id = 'friend-referrer'`).run();
        sqlite.prepare(`UPDATE friends SET user_id = 'user-1' WHERE id = 'friend-1'`).run();
      }
      await applyMileageRulesForEvent(db, {
        eventType: 'booking_created', source: 'booking', sourceEventId: `unlinked-row-${phase}`,
        friendId: 'friend-1', occurredAt: '2026-08-05T10:00:00.000+09:00',
      });
      await processPendingMileageEvents(db, { now: '2026-08-10T10:00:00.000+09:00' });
    }
    expect(sqlite.prepare(
      `SELECT beneficiary_friend_id FROM mileage_ledger WHERE mileage_rule_id = 'builtin-referral-booking-created'`,
    ).all()).toEqual([{ beneficiary_friend_id: 'friend-referrer' }]);
  });

  it('does not award quality miles for a self-referral', async () => {
    sqlite.prepare(
      `INSERT INTO affiliates (id, name, code, friend_id)
       VALUES ('affiliate-self', '本人', 'SELF', 'friend-1')`,
    ).run();
    sqlite.prepare(
      `INSERT INTO affiliate_links (id, affiliate_id, ref_code, is_active, created_at)
       VALUES ('affiliate-link-self', 'affiliate-self', 'SELFREF', 1, '2026-08-01')`,
    ).run();
    sqlite.prepare(
      `UPDATE friends SET created_at = '2026-08-01T10:00:00.000+09:00' WHERE id = 'friend-1'`,
    ).run();
    sqlite.prepare(
      `INSERT INTO ref_tracking (id, ref_code, friend_id, created_at)
       VALUES ('self-touch', 'SELFREF', 'friend-1', '2026-08-01T10:00:01.000+09:00')`,
    ).run();

    await applyMileageRulesForEvent(db, {
      eventType: 'booking_created', source: 'booking', sourceEventId: 'self-booking',
      friendId: 'friend-1', occurredAt: '2026-08-02T10:00:00.000+09:00',
    });
    await processPendingMileageEvents(db, { now: '2026-08-10T10:00:00.000+09:00' });
    expect((await getMileageSummaryForFriend(db, 'friend-1')).available).toBe(20);
  });
});
