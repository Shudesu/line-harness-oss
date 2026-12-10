import { describe, expect, test, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';

// We assert on the SQL/binds the route forwards to D1. The DB-helper path
// (no lineAccountId query) is mocked separately on @line-crm/db.
const dbMocks = {
  getAutomations: vi.fn(),
  getAutomationById: vi.fn(),
  createAutomation: vi.fn(),
  updateAutomation: vi.fn(),
  deleteAutomation: vi.fn(),
  getAutomationLogs: vi.fn(),
};
vi.mock('@line-crm/db', async () => ({ ...await vi.importActual('@line-crm/db'), ...dbMocks }));

const { automations } = await import('./automations.js');

interface AutomationRow {
  id: string;
  name: string;
  description: string | null;
  event_type: string;
  conditions: string;
  actions: string;
  is_active: number;
  priority: number;
  created_at: string;
  updated_at: string;
  line_account_id: string | null;
}

function makeAutomationDb(rows: AutomationRow[]) {
  const calls: { sql: string; binds: unknown[] }[] = [];
  const db = {
    prepare(sql: string) {
      let bound: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          bound = args;
          return stmt;
        },
        async all() {
          calls.push({ sql, binds: bound });
          // NULL-aware filter: row matches when its line_account_id is NULL
          // (global) OR equals the bound lineAccountId.
          if (/FROM automations\b/i.test(sql) && /line_account_id IS NULL/i.test(sql)) {
            const [lineAccountId] = bound as [string];
            const filtered = rows.filter(
              (r) => r.line_account_id == null || r.line_account_id === lineAccountId,
            );
            return { results: filtered };
          }
          return { results: [] };
        },
      };
      return stmt;
    },
  } as unknown as D1Database;
  return { db, calls };
}

function setupApp(db: D1Database, policy?: string) {
  const app = new Hono<{ Bindings: { DB: D1Database; OUTBOUND_URL_POLICY?: string } }>();
  app.use('*', async (c, next) => {
    c.env = { DB: db, OUTBOUND_URL_POLICY: policy };
    await next();
  });
  app.route('/', automations);
  return app;
}

const rowBase = {
  description: null,
  event_type: 'message_received',
  conditions: '{}',
  actions: '[]',
  is_active: 1,
  priority: 0,
  created_at: '2026-05-20T00:00:00.000',
  updated_at: '2026-05-20T00:00:00.000',
};

beforeEach(() => {
  for (const fn of Object.values(dbMocks)) fn.mockReset();
});

describe('GET /api/automations?lineAccountId=X', () => {
  test('includes both account-bound and global (NULL) automations', async () => {
    const rows: AutomationRow[] = [
      { id: 'a-global', name: 'global', line_account_id: null, ...rowBase },
      { id: 'a-acc1', name: 'acc1', line_account_id: 'acc-1', ...rowBase },
      { id: 'a-acc2', name: 'acc2', line_account_id: 'acc-2', ...rowBase },
    ];
    const { db, calls } = makeAutomationDb(rows);

    const res = await setupApp(db).request('/api/automations?lineAccountId=acc-1');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      data: { id: string; lineAccountId: string | null }[];
    };
    expect(body.success).toBe(true);
    const ids = body.data.map((d) => d.id).sort();
    // The engine (event-bus.ts:149) fires automations whose line_account_id
    // is NULL OR equal to the active account. The list endpoint must mirror
    // that scope, otherwise globals + freshly-created records disappear in
    // the UI even though they will still execute.
    expect(ids).toEqual(['a-acc1', 'a-global']);
    // Scope must be surfaced so callers can tell globals from account-bound
    // rows — otherwise the UI cannot safely offer per-account edit/disable.
    const byId = new Map(body.data.map((d) => [d.id, d.lineAccountId] as const));
    expect(byId.get('a-global')).toBeNull();
    expect(byId.get('a-acc1')).toBe('acc-1');
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toMatch(/line_account_id IS NULL/);
    expect(calls[0].sql).toMatch(/line_account_id = \?/);
    expect(calls[0].binds).toEqual(['acc-1']);
  });

  test('falls back to getAutomations helper when no lineAccountId is provided', async () => {
    dbMocks.getAutomations.mockResolvedValue([
      { id: 'a-x', name: 'x', line_account_id: null, ...rowBase },
    ]);
    const { db } = makeAutomationDb([]);

    const res = await setupApp(db).request('/api/automations');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: { id: string }[] };
    expect(body.data.map((d) => d.id)).toEqual(['a-x']);
    expect(dbMocks.getAutomations).toHaveBeenCalledTimes(1);
  });

  test('returns empty array when filter matches nothing and no globals exist', async () => {
    const rows: AutomationRow[] = [
      { id: 'a-other', name: 'other', line_account_id: 'acc-other', ...rowBase },
    ];
    const { db } = makeAutomationDb(rows);

    const res = await setupApp(db).request('/api/automations?lineAccountId=acc-1');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: unknown[] };
    expect(body.data).toEqual([]);
  });
});


describe('automation action validation errors', () => {
  test.each(['POST', 'PUT'])('%s returns 400 for invalid actions', async (method) => {
    const { AutomationActionError } = await import('@line-crm/db');
    dbMocks.createAutomation.mockRejectedValue(new AutomationActionError('action.tagId is required'));
    dbMocks.updateAutomation.mockRejectedValue(new AutomationActionError('action.tagId is required'));
    dbMocks.getAutomationById.mockResolvedValue({ id: 'a-1', ...rowBase });
    const { db } = makeAutomationDb([]);
    const response = await setupApp(db).request('/api/automations' + (method === 'PUT' ? '/a-1' : ''), {
      method, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'rule', eventType: 'follow', actions: [{ type: 'add_tag' }] }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ success: false, error: 'action.tagId is required' });
  });
});

describe('automation outbound destination validation', () => {
  const actions = [{ type: 'send_webhook', params: { url: 'https://127.0.0.1/secret' } }];
  beforeEach(() => {
    vi.clearAllMocks();
    dbMocks.getAutomationById.mockResolvedValue({ ...rowBase, id: 'a1', name: 'Test', actions: JSON.stringify(actions) });
    dbMocks.getAutomationLogs.mockResolvedValue([]);
  });
  test('enforce refuses unsafe create before any write', async () => {
    const app = setupApp({} as D1Database, 'enforce');
    const response = await app.request('/api/automations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Test', eventType: 'message_received', actions }) });
    expect(response.status).toBe(400); expect(dbMocks.createAutomation).not.toHaveBeenCalled();
  });
  test('enforce also checks stored actions when reactivating a rule', async () => {
    const app = setupApp({} as D1Database, 'enforce');
    const response = await app.request('/api/automations/a1', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ isActive: true }) });
    expect(response.status).toBe(400); expect(dbMocks.updateAutomation).not.toHaveBeenCalled();
  });
  test('warn preserves create and returns a warning without leaking the destination', async () => {
    dbMocks.createAutomation.mockResolvedValue({ ...rowBase, id: 'a1', name: 'Test', actions: JSON.stringify(actions) });
    const response = await setupApp({} as D1Database, 'warn').request('/api/automations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Test', eventType: 'message_received', actions }) });
    expect(response.status).toBe(201); expect((await response.json() as { warnings: string[] }).warnings).toEqual(['non_public_address']);
  });
  test('enforce checks a legacy flat url and saves the canonical shape', async () => {
    const flat = [{ type: 'send_webhook', url: 'https://127.0.0.1/secret' }];
    const app = setupApp({} as D1Database, 'enforce');
    const post = await app.request('/api/automations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Test', eventType: 'message_received', actions: flat }) });
    expect(post.status).toBe(400); expect(await post.json()).toMatchObject({ error: 'webhook_url_invalid' });
    const put = await app.request('/api/automations/a1', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ actions: flat }) });
    expect(put.status).toBe(400); expect(await put.json()).toMatchObject({ error: 'webhook_url_invalid' });
    expect(dbMocks.createAutomation).not.toHaveBeenCalled(); expect(dbMocks.updateAutomation).not.toHaveBeenCalled();
  });
  test('enforce checks a stored legacy flat url when reactivating a rule', async () => {
    dbMocks.getAutomationById.mockResolvedValue({ ...rowBase, id: 'a1', name: 'Test', actions: JSON.stringify([{ type: 'send_webhook', url: 'https://127.0.0.1/secret' }, { type: 'add_tag' }]) });
    const response = await setupApp({} as D1Database, 'enforce').request('/api/automations/a1', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ isActive: true }) });
    expect(response.status).toBe(400); expect(await response.json()).toMatchObject({ error: 'webhook_url_invalid', reason: 'non_public_address' });
    expect(dbMocks.updateAutomation).not.toHaveBeenCalled();
  });
  test('existing rule details remain readable', async () => {
    const response = await setupApp({} as D1Database, 'enforce').request('/api/automations/a1');
    expect(response.status).toBe(200);
  });
});
