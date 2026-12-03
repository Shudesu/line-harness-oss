import { beforeEach, describe, expect, test, vi } from 'vitest';
import { Hono } from 'hono';

const dbMocks = {
  getBroadcasts: vi.fn(),
  getBroadcastById: vi.fn(),
  createBroadcast: vi.fn(),
  updateBroadcast: vi.fn(),
  deleteBroadcast: vi.fn(),
  getLineAccountById: vi.fn(),
};
vi.mock('@line-crm/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@line-crm/db')>(),
  ...dbMocks,
}));

const { broadcasts } = await import('./broadcasts.js');

const KEY = '11111111-2222-4333-8444-555555555555';
const requestBody = {
  title: '朝のお知らせ',
  messageType: 'text',
  messageContent: '{{name}}さん、おはようございます',
  targetType: 'all',
  scheduledAt: '2026-08-12T09:00:00.000+09:00',
  lineAccountId: 'account-1',
  trackLinks: true,
};

const row = {
  id: KEY,
  title: requestBody.title,
  message_type: requestBody.messageType,
  message_content: requestBody.messageContent,
  target_type: requestBody.targetType,
  target_tag_id: null,
  status: 'scheduled',
  scheduled_at: requestBody.scheduledAt,
  sent_at: null,
  total_count: 0,
  success_count: 0,
  created_at: '2026-08-11T12:00:00.000+09:00',
  account_ids: null,
  dedup_priority: null,
  failed_account_ids: null,
  dedup_progress: null,
  batch_lock_at: null,
  track_links: 1,
  line_account_id: requestBody.lineAccountId,
  alt_text: null,
};

function setupApp(db = {} as D1Database) {
  const app = new Hono<{ Bindings: { DB: D1Database; LINE_CHANNEL_ACCESS_TOKEN: string } }>();
  app.use('*', async (c, next) => {
    c.env = { DB: db, LINE_CHANNEL_ACCESS_TOKEN: 'synthetic-default' };
    await next();
  });
  app.route('/', broadcasts);
  return app;
}

beforeEach(() => {
  for (const fn of Object.values(dbMocks)) fn.mockReset();
});
describe('POST /api/broadcasts idempotency', () => {
  test('creates with the idempotency key as the stable broadcast id', async () => {
    dbMocks.getBroadcastById.mockResolvedValueOnce(null);
    dbMocks.getLineAccountById.mockResolvedValueOnce({ id: requestBody.lineAccountId });
    dbMocks.createBroadcast.mockResolvedValueOnce(row);

    const response = await setupApp().request('/api/broadcasts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': KEY },
      body: JSON.stringify(requestBody),
    });

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ data: { lineAccountId: requestBody.lineAccountId } });
    expect(dbMocks.createBroadcast).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      id: KEY,
      lineAccountId: 'account-1',
      messageContent: requestBody.messageContent,
    }));
  });

  test.each([
    row,
    { ...row, status: 'sending', scheduled_at: '2026-08-12T00:00:00.000Z' },
  ])('returns the existing row without creating a duplicate when replayed in $status', async (existing) => {
    dbMocks.getBroadcastById.mockResolvedValueOnce(existing);

    const response = await setupApp().request('/api/broadcasts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': KEY },
      body: JSON.stringify(requestBody),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('Idempotency-Replayed')).toBe('true');
    expect(dbMocks.createBroadcast).not.toHaveBeenCalled();
    expect((await response.json() as { data: { id: string } }).data.id).toBe(KEY);
  });

  test('replays after the scheduler rewrote scheduled_at as UTC', async () => {
    dbMocks.getBroadcastById.mockResolvedValueOnce({ ...row, status: 'sent', scheduled_at: '2026-08-12T00:00:00.000Z' });

    const response = await setupApp().request('/api/broadcasts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': KEY },
      body: JSON.stringify(requestBody),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('Idempotency-Replayed')).toBe('true');
    expect(dbMocks.createBroadcast).not.toHaveBeenCalled();
  });

  test('rejects reuse of the same key for a different scheduled time', async () => {
    dbMocks.getBroadcastById.mockResolvedValueOnce(row);

    const response = await setupApp().request('/api/broadcasts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': KEY },
      body: JSON.stringify({ ...requestBody, scheduledAt: '2026-08-12T10:00:00.000+09:00' }),
    });

    expect(response.status).toBe(409);
    expect(dbMocks.createBroadcast).not.toHaveBeenCalled();
  });

  test('rejects reuse of the same key for different content', async () => {
    dbMocks.getBroadcastById.mockResolvedValueOnce(row);

    const response = await setupApp().request('/api/broadcasts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': KEY },
      body: JSON.stringify({ ...requestBody, messageContent: '別の内容' }),
    });

    expect(response.status).toBe(409);
    expect(dbMocks.createBroadcast).not.toHaveBeenCalled();
  });

  test('rejects a malformed key before touching the database', async () => {
    const response = await setupApp().request('/api/broadcasts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'not-a-uuid' },
      body: JSON.stringify(requestBody),
    });

    expect(response.status).toBe(400);
    expect(dbMocks.getBroadcastById).not.toHaveBeenCalled();
    expect(dbMocks.createBroadcast).not.toHaveBeenCalled();
  });
});


test.each(['unknown-account', '', 42])('rejects invalid sender %s before inserting a broadcast', async (lineAccountId) => {
  dbMocks.getLineAccountById.mockResolvedValueOnce(null);
  dbMocks.createBroadcast.mockResolvedValueOnce(row);

  const response = await setupApp().request('/api/broadcasts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...requestBody, lineAccountId }),
  });

  expect(response.status).toBe(400);
  expect(dbMocks.createBroadcast).not.toHaveBeenCalled();
});

test('does not validate lineAccountId for multi-account-dedup broadcasts', async () => {
  dbMocks.createBroadcast.mockResolvedValueOnce(row);

  const response = await setupApp().request('/api/broadcasts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...requestBody,
      targetType: 'multi-account-dedup',
      accountIds: ['account-1'],
      dedupPriority: [],
      lineAccountId: 'stale-account',
    }),
  });

  expect(response.status).toBe(201);
  expect(dbMocks.getLineAccountById).not.toHaveBeenCalled();
  expect(dbMocks.createBroadcast).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ targetType: 'multi-account-dedup', accountIds: ['account-1'] }));
});

describe('POST /api/broadcasts/:id/fetch-insight', () => {
  function setupInsight(accountId: string | null, insight: {
    line_request_id: string | null;
    aggregation_unit: string | null;
  }, registered = true) {
    dbMocks.getBroadcastById.mockResolvedValueOnce({ ...row, status: 'sent', sent_at: row.scheduled_at });
    const db = {
      prepare: vi.fn((sql: string) => {
        if (sql.includes('FROM line_accounts')) {
          return { first: vi.fn().mockResolvedValue(registered ? { id: 'registered-account' } : null) };
        }
        return {
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue(sql.includes('FROM broadcasts')
              ? { ...insight, line_account_id: accountId, target_type: row.target_type }
              : null),
            run: vi.fn().mockResolvedValue({}),
          }),
        };
      }),
    } as unknown as D1Database;
    return setupApp(db);
  }

  const event = { line_request_id: 'request', aggregation_unit: null };
  const unit = { line_request_id: null, aggregation_unit: 'unit' };
  const path = '/api/broadcasts/example/fetch-insight';
  const options = { method: 'POST' };

  test.each([event, unit])('rejects insights for a deleted sender (%j)', async (insight) => {
    dbMocks.getLineAccountById.mockResolvedValueOnce(null);
    const fetch = vi.fn().mockRejectedValue(new Error('Unexpected LINE call'));
    vi.stubGlobal('fetch', fetch);
    try {
      const response = await setupInsight(row.line_account_id, insight).request(path, options);
      expect(response.status).toBe(400);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('rejects unbound insights when a LINE account is registered', async () => {
    const fetch = vi.fn().mockRejectedValue(new Error('Unexpected LINE call'));
    vi.stubGlobal('fetch', fetch);
    try {
      const response = await setupInsight(null, event).request(path, options);
      expect(response.status).toBe(400);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test.each([
    { accountId: 'account-1', registered: true, token: 'synthetic-account' },
    { accountId: null, registered: false, token: 'synthetic-default' },
  ])('uses the expected channel for historical insights (%j)', async ({ accountId, registered, token }) => {
    dbMocks.getLineAccountById.mockResolvedValueOnce({ is_active: 0, channel_access_token: 'synthetic-account' });
    const fetch = vi.fn().mockResolvedValue(Response.json({ overview: { delivered: 3 } }));
    vi.stubGlobal('fetch', fetch);
    try {
      const response = await setupInsight(accountId, event, registered).request(path, options);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ data: { delivered: 3 } });
      expect(fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
        headers: expect.objectContaining({ Authorization: `Bearer ${token}` }),
      }));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
