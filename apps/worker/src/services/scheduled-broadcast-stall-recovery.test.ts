// #371: a scheduled tag / all broadcast whose invocation is terminated after
// the scheduled → sending claim (CPU limit, deploy, ...) must not stay
// 'sending' forever with nothing sent.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { Hono } from 'hono';
import { LineClient } from '@line-crm/line-sdk';
import { claimScheduledBroadcast, getBroadcastById, recoverStalledBroadcasts } from '@line-crm/db';
import { sqliteD1 } from '../test-support/sqlite-d1.js';
import { broadcasts } from '../routes/broadcasts.js';
import { processScheduledBroadcasts } from './broadcast.js';

vi.mock('./stealth.js', () => ({ sleep: async () => {}, calculateStaggerDelay: () => 0, addMessageVariation: (s: string) => s }));
const schema = readFileSync(new URL('../../../../packages/db/bootstrap.sql', import.meta.url), 'utf8');
const closes: Array<() => void> = [];
afterEach(() => {
  for (const close of closes.splice(0)) close();
  vi.restoreAllMocks();
});

function setup(targetType: 'tag' | 'all') {
  const { db, sqlite } = sqliteD1();
  closes.push(() => sqlite.close());
  sqlite.exec(schema);
  db.batch = async <T>(statements: D1PreparedStatement[]) => {
    sqlite.exec('BEGIN');
    try { const result = []; for (const statement of statements) result.push(await statement.run<T>()); sqlite.exec('COMMIT'); return result; }
    catch (error) { sqlite.exec('ROLLBACK'); throw error; }
  };
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Real network forbidden'));
  vi.spyOn(LineClient.prototype, 'getMessageQuotaConsumption').mockResolvedValue({ totalUsage: 0 });
  const quota = vi.spyOn(LineClient.prototype, 'getMessageQuota').mockResolvedValue({ type: 'none' });
  const multicast = vi.spyOn(LineClient.prototype, 'multicast').mockResolvedValue({ data: {}, requestId: 'synthetic' });
  const sendAll = vi.spyOn(LineClient.prototype, 'broadcast').mockResolvedValue({ data: {}, requestId: 'synthetic' });

  sqlite.exec("INSERT INTO tags(id,name) VALUES('tag','Audience')");
  sqlite.prepare(
    'INSERT INTO line_accounts(id,channel_id,name,channel_access_token,channel_secret,is_active) VALUES(?,?,?,?,?,1)',
  ).run('a', 'a', 'a', 'test-token-a', 'synthetic-secret');
  for (let i = 0; i < 3; i++) {
    sqlite.prepare('INSERT INTO friends(id,line_user_id,display_name,line_account_id) VALUES(?,?,?,?)').run(`f${i}`, `line-f${i}`, `f${i}`, 'a');
    sqlite.prepare("INSERT INTO friend_tags(friend_id,tag_id) VALUES(?,'tag')").run(`f${i}`);
  }
  sqlite.prepare(`INSERT INTO broadcasts(id,title,message_type,message_content,target_type,target_tag_id,line_account_id,status,scheduled_at,track_links)
    VALUES('campaign','Campaign','text','Hello',?,?, 'a','scheduled',?,0)`)
    .run(targetType, targetType === 'tag' ? 'tag' : null, new Date(Date.now() - 60_000).toISOString());

  const state = () => sqlite.prepare(
    "SELECT status,success_count,sent_at,batch_offset,batch_lock_at,last_error FROM broadcasts WHERE id='campaign'",
  ).get() as Record<string, unknown>;
  // Move the recorded claim time into the past, as if the cron ticks kept
  // failing for a while after the terminated invocation.
  const ageClaim = (minutes: number) => sqlite.prepare(
    `UPDATE broadcasts SET batch_lock_at = strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours', ?) WHERE id = 'campaign'`,
  ).run(`-${minutes} minutes`);

  /**
   * Simulates the runtime terminating the cron invocation right after the
   * claim: the pre-send quota lookup never settles, so neither the success path
   * nor any catch runs — exactly the state left behind by exceededResources.
   */
  async function runTerminatedInvocation() {
    quota.mockImplementationOnce(() => new Promise(() => {}));
    void processScheduledBroadcasts(db, new LineClient('test-default'));
    await vi.waitFor(() => expect(quota).toHaveBeenCalled());
  }

  return { db, sqlite, state, ageClaim, runTerminatedInvocation, multicast, sendAll };
}

describe('scheduled inline broadcast terminated mid-send (#371)', () => {
  for (const targetType of ['tag', 'all'] as const) {
    it(`${targetType}: is returned to scheduled once the claim is stale, then delivered once`, async () => {
      const s = setup(targetType);
      await s.runTerminatedInvocation();

      expect(s.state()).toMatchObject({ status: 'sending', success_count: 0, sent_at: null, batch_offset: 0 });
      expect(s.state().batch_lock_at).toEqual(expect.any(String));

      // A fresh claim may still belong to a live invocation: leave it alone.
      s.ageClaim(5);
      await recoverStalledBroadcasts(s.db);
      expect(s.state().status).toBe('sending');

      s.ageClaim(31);
      await recoverStalledBroadcasts(s.db);
      expect(s.state()).toMatchObject({ status: 'scheduled' });
      expect(s.state().last_error).toEqual(expect.any(String));

      await processScheduledBroadcasts(s.db, new LineClient('test-default'));
      expect(s.state()).toMatchObject({ status: 'sent', success_count: 3, last_error: null, batch_lock_at: null });
      expect(targetType === 'tag' ? s.multicast : s.sendAll).toHaveBeenCalledTimes(1);
    });
  }

  for (const targetType of ['tag', 'all'] as const) {
    it(`${targetType}: is never resent when terminated during the LINE request (outcome unknown)`, async () => {
      const s = setup(targetType);
      const send = targetType === 'tag' ? s.multicast : s.sendAll;
      send.mockImplementationOnce(() => new Promise(() => {}));
      void processScheduledBroadcasts(s.db, new LineClient('test-default'));
      await vi.waitFor(() => expect(send).toHaveBeenCalled());

      expect(s.state()).toMatchObject({ status: 'sending', success_count: 0, batch_lock_at: null });
      await recoverStalledBroadcasts(s.db);
      await processScheduledBroadcasts(s.db, new LineClient('test-default'));
      expect(s.state().status).toBe('sending');
      expect(send).toHaveBeenCalledTimes(1);
    });
  }

  const makeOverdue = (s: ReturnType<typeof setup>) => s.sqlite
    .prepare("UPDATE broadcasts SET scheduled_at = ? WHERE id = 'campaign'")
    .run(new Date(Date.now() - 121 * 60_000).toISOString());

  it('does not send a requeued broadcast once its 2 hour window has passed', async () => {
    const s = setup('tag');
    await s.runTerminatedInvocation();
    s.ageClaim(31);
    await recoverStalledBroadcasts(s.db);
    expect(s.state().status).toBe('scheduled');

    makeOverdue(s);
    await processScheduledBroadcasts(s.db, new LineClient('test-default'));
    expect(s.state()).toMatchObject({ status: 'draft', batch_lock_at: null });
    expect(s.state().last_error).toContain('下書きに戻しました');
    expect(s.multicast).not.toHaveBeenCalled();
  });

  async function requeue() {
    const s = setup('tag');
    await s.runTerminatedInvocation();
    s.ageClaim(31);
    await recoverStalledBroadcasts(s.db);
    return s;
  }

  it('keeps the retry deadline when a requeued send fails before sending and is rolled back', async () => {
    const s = await requeue();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Fails inside processBroadcastSend before anything is sent, outside its inner try.
    s.sqlite.exec(`CREATE TRIGGER fail_prepare BEFORE UPDATE OF status ON broadcasts
      WHEN OLD.status = 'sending' AND NEW.status = 'sending' BEGIN SELECT RAISE(ABORT, 'transient'); END`);
    await processScheduledBroadcasts(s.db, new LineClient('test-default'));
    expect(s.state()).toMatchObject({ status: 'scheduled' });
    expect(s.state().batch_lock_at).toEqual(expect.any(String));

    s.sqlite.exec('DROP TRIGGER fail_prepare');
    makeOverdue(s);
    await processScheduledBroadcasts(s.db, new LineClient('test-default'));
    expect(s.state()).toMatchObject({ status: 'draft', batch_lock_at: null });
    expect(s.multicast).not.toHaveBeenCalled();
  });

  it('keeps the retry deadline after immediate send preparation fails', async () => {
    const s = await requeue();
    const marker = s.state().batch_lock_at;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    s.sqlite.exec(`CREATE TRIGGER fail_prepare BEFORE UPDATE OF status ON broadcasts
      WHEN OLD.status = 'sending' AND NEW.status = 'sending' BEGIN SELECT RAISE(ABORT, 'transient'); END`);
    const app = new Hono();
    app.route('/', broadcasts);
    const response = await app.request('/api/broadcasts/campaign/send', { method: 'POST' }, {
      DB: s.db, LINE_CHANNEL_ACCESS_TOKEN: 'test-default',
    });
    expect(response.status).toBe(500);
    expect(s.state()).toMatchObject({ status: 'scheduled', batch_lock_at: marker });
    expect(s.multicast).not.toHaveBeenCalled();
  });

  it('expires an overdue retry even if a newer reservation hits the quota gate first', async () => {
    const s = await requeue();
    makeOverdue(s);
    s.sqlite.prepare(`INSERT INTO broadcasts(id,title,message_type,message_content,target_type,status,scheduled_at)
      VALUES('newer','Newer','text','Hello','all','scheduled',?)`)
      .run(new Date(Date.now() - 60_000).toISOString());

    await processScheduledBroadcasts(s.db, new LineClient('test-default'), undefined, { QUOTA_FRIENDS_MAX: '1' });

    expect(s.state()).toMatchObject({ status: 'draft', batch_lock_at: null });
    expect(s.sqlite.prepare("SELECT status FROM broadcasts WHERE id = 'newer'").get()).toMatchObject({ status: 'scheduled' });
    expect(s.multicast).not.toHaveBeenCalled();
    expect(s.sendAll).not.toHaveBeenCalled();
  });

  const edit = (s: ReturnType<typeof setup>, body: Record<string, unknown>) => {
    const app = new Hono();
    app.route('/', broadcasts);
    return app.request('/api/broadcasts/campaign', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, { DB: s.db });
  };
  const scheduledAt = (s: ReturnType<typeof setup>) => (s.sqlite
    .prepare("SELECT scheduled_at FROM broadcasts WHERE id = 'campaign'").get() as { scheduled_at: string }).scheduled_at;
  const jstSpelling = (iso: string) => new Date(Date.parse(iso) + 9 * 60 * 60_000).toISOString().replace('Z', '+09:00');

  it('keeps the retry deadline when a requeued broadcast is edited without rescheduling', async () => {
    const s = await requeue();
    const marker = s.state().batch_lock_at;

    expect((await edit(s, { title: 'Renamed' })).status).toBe(200);
    expect(s.state()).toMatchObject({ status: 'scheduled', batch_lock_at: marker });
    // The same instant in another spelling is not a new reservation.
    expect((await edit(s, { scheduledAt: jstSpelling(scheduledAt(s)) })).status).toBe(200);
    expect(s.state()).toMatchObject({ status: 'scheduled', batch_lock_at: marker });

    makeOverdue(s);
    await processScheduledBroadcasts(s.db, new LineClient('test-default'));
    expect(s.state().status).toBe('draft');
    expect(s.multicast).not.toHaveBeenCalled();
  });

  it('keeps the retry deadline across repeated saves of a compact timezone offset', async () => {
    const s = await requeue();
    const marker = s.state().batch_lock_at;
    const stored = scheduledAt(s);
    const compact = jstSpelling(stored).replace('+09:00', '+0900');

    for (let save = 0; save < 2; save++) {
      expect((await edit(s, { scheduledAt: compact })).status).toBe(200);
      expect(s.state()).toMatchObject({ status: 'scheduled', batch_lock_at: marker });
      expect(scheduledAt(s)).toBe(stored);
    }
  });

  for (const [name, body] of [
    ['rescheduled', { scheduledAt: new Date(Date.now() + 60 * 60_000).toISOString() }],
    ['returned to draft', { scheduledAt: null }],
  ] as const) {
    it(`drops the retry deadline when a requeued broadcast is ${name}`, async () => {
      const s = await requeue();
      expect((await edit(s, body)).status).toBe(200);
      expect(s.state().batch_lock_at).toBeNull();
    });
  }

  it('still sends other due reservations when expiring an overdue retry fails', async () => {
    const s = await requeue();
    makeOverdue(s);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    s.sqlite.exec(`CREATE TRIGGER fail_expiry BEFORE UPDATE ON broadcasts
      WHEN OLD.id = 'campaign' BEGIN SELECT RAISE(ABORT, 'transient'); END`);
    s.sqlite.prepare(`INSERT INTO broadcasts(id,title,message_type,message_content,target_type,target_tag_id,line_account_id,status,scheduled_at,track_links)
      VALUES('other','Other','text','Hello','tag','tag','a','scheduled',?,0)`)
      .run(new Date(Date.now() - 60_000).toISOString());

    await processScheduledBroadcasts(s.db, new LineClient('test-default'));

    expect(s.sqlite.prepare("SELECT status FROM broadcasts WHERE id = 'other'").get()).toEqual({ status: 'sent' });
    expect(s.state().status).toBe('scheduled');
    expect(s.multicast).toHaveBeenCalledTimes(1);
  });

  it('orders due reservations by instant, not by timestamp spelling', async () => {
    const s = await requeue();
    // Older than the requeued row (stored as UTC ISO), but sorts after it as text.
    s.sqlite.prepare(`INSERT INTO broadcasts(id,title,message_type,message_content,target_type,target_tag_id,line_account_id,status,scheduled_at,track_links)
      VALUES('older','Older','text','Older','tag','tag','a','scheduled',?,0)`)
      .run(jstSpelling(new Date(Date.now() - 10 * 60_000).toISOString()));

    await processScheduledBroadcasts(s.db, new LineClient('test-default'));

    expect(s.multicast.mock.calls.map((call) => call[1])).toMatchObject([[{ text: 'Hello' }], [{ text: 'Older' }]]);
  });

  it('checks the deadline again in the claim itself', async () => {
    const s = await requeue();
    makeOverdue(s);
    const reservation = (await getBroadcastById(s.db, 'campaign'))!;
    expect(await claimScheduledBroadcast(s.db, reservation, '2026-01-01T00:00:00.000')).toBe(false);
    expect(s.state().status).toBe('scheduled');
  });

  it('recovers a due reservation created with a compact timezone offset', async () => {
    const s = setup('tag');
    const time = new Date(Date.now() - 60_000).toISOString();
    s.sqlite.prepare("UPDATE broadcasts SET scheduled_at = ? WHERE id = 'campaign'")
      .run(time.replace('Z', '+0000'));
    await s.runTerminatedInvocation();
    s.ageClaim(31);
    await recoverStalledBroadcasts(s.db);
    expect(s.state().status).toBe('scheduled');
    expect(s.sqlite.prepare("SELECT scheduled_at FROM broadcasts WHERE id = 'campaign'").get())
      .toEqual({ scheduled_at: time });
  });

  it('never rolls back another invocation when its own claim fails', async () => {
    const s = await requeue();
    const prepare = s.db.prepare.bind(s.db);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(s.db, 'prepare').mockImplementation((sql) => {
      if (sql.includes("SET status = 'sending', batch_lock_at = ?")) {
        s.sqlite.exec("UPDATE broadcasts SET status = 'sending', batch_lock_at = NULL WHERE id = 'campaign'");
        throw new Error('claim failed while another invocation was sending');
      }
      return prepare(sql);
    });

    await processScheduledBroadcasts(s.db, new LineClient('test-default'));
    expect(s.state()).toMatchObject({ status: 'sending', batch_lock_at: null });
    expect(s.multicast).not.toHaveBeenCalled();
  });

  it('an edit that raced the cron claim writes nothing and keeps the claim recoverable', async () => {
    const s = setup('tag');
    const prepare = s.db.prepare.bind(s.db);
    // The cron claims after the edit passed its status check, right before it writes.
    vi.spyOn(s.db, 'prepare').mockImplementation((sql) => {
      if (sql.startsWith('UPDATE broadcasts SET title = ?')) {
        s.sqlite.exec("UPDATE broadcasts SET status = 'sending' WHERE id = 'campaign'");
        s.ageClaim(31);
      }
      return prepare(sql);
    });
    const app = new Hono();
    app.route('/', broadcasts);
    const response = await app.request('/api/broadcasts/campaign', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Renamed' }),
    }, { DB: s.db });

    expect(response.status).toBe(409);
    expect(s.state()).toMatchObject({ status: 'sending', batch_lock_at: expect.any(String) });
    expect(s.sqlite.prepare("SELECT title FROM broadcasts WHERE id = 'campaign'").get()).toEqual({ title: 'Campaign' });
    await recoverStalledBroadcasts(s.db);
    expect(s.state().status).toBe('scheduled');
  });

  it('returns to draft instead of requeueing once the scheduled time is more than 2 hours old', async () => {
    const s = setup('tag');
    await s.runTerminatedInvocation();
    makeOverdue(s);
    s.ageClaim(31);
    await recoverStalledBroadcasts(s.db);

    expect(s.state()).toMatchObject({ status: 'draft', batch_lock_at: null });
    expect(s.state().last_error).toContain('下書きに戻しました');
  });

  it('does not revert a stale claim once a batch was logged as sent', async () => {
    const s = setup('tag');
    await s.runTerminatedInvocation();
    s.sqlite.prepare(`INSERT INTO messages_log(id,friend_id,direction,message_type,content,broadcast_id,source,created_at)
      VALUES('log','f0','outgoing','text','Hello','campaign','broadcast','2000-01-01T00:00:00Z')`).run();
    s.ageClaim(31);
    await recoverStalledBroadcasts(s.db);
    expect(s.state().status).toBe('sending');
  });

  it('does not revert a stale claim once LINE accepted the broadcast', async () => {
    const s = setup('all');
    await s.runTerminatedInvocation();
    s.sqlite.prepare("UPDATE broadcasts SET line_request_id = 'req' WHERE id = 'campaign'").run();
    s.ageClaim(31);
    await recoverStalledBroadcasts(s.db);
    expect(s.state().status).toBe('sending');
  });

  it('an immediate send clears a claim time left by an earlier scheduled attempt', async () => {
    const s = setup('tag');
    s.sqlite.prepare(
      "UPDATE broadcasts SET status = 'draft', batch_lock_at = strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours', '-2 hours') WHERE id = 'campaign'",
    ).run();
    // The immediate route claims and then stalls before sending.
    const quota = vi.mocked(LineClient.prototype.getMessageQuota);
    quota.mockImplementationOnce(() => new Promise(() => {}));
    const app = new Hono();
    app.route('/', broadcasts);
    void app.request('/api/broadcasts/campaign/send', { method: 'POST' }, { DB: s.db, LINE_CHANNEL_ACCESS_TOKEN: 'test-default' });
    await vi.waitFor(() => expect(quota).toHaveBeenCalled());

    expect(s.state()).toMatchObject({ status: 'sending', batch_lock_at: null });
    await recoverStalledBroadcasts(s.db);
    expect(s.state().status).toBe('sending');
  });
});
