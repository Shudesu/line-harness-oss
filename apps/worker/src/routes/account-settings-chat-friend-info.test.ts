import { afterEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { authMiddleware } from '../middleware/auth.js';
import { createAuthTestDb } from '../test-support/auth-db.js';
import { accountSettings } from './account-settings.js';
import type { Env } from '../index.js';

const PATH = '/api/account-settings/chat-friend-info';
const DEFAULTS = {
  metadataMode: 'all',
  metadataFields: [],
  showEmptyMetadata: false,
  tagMode: 'all',
  tagIds: [],
};

const stores: ReturnType<typeof createAuthTestDb>[] = [];
afterEach(() => stores.splice(0).forEach((s) => s.close()));

function setup(policy: 'legacy' | 'strict' = 'strict') {
  const s = createAuthTestDb();
  stores.push(s);
  s.sql
    .prepare("INSERT INTO staff_members(id,name,role,api_key,is_active) VALUES('staff-2','Operator','staff','operator-key',1)")
    .run();
  const app = new Hono<Env>();
  app.use('*', authMiddleware);
  app.route('/', accountSettings);
  const env = { DB: s.db, API_KEY: 'owner-key', STAFF_ROLE_POLICY: policy } as unknown as Env['Bindings'];
  const request = (token: string, method = 'GET', body?: unknown) =>
    app.request(PATH, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    }, env);
  const stored = () =>
    s.sql
      .prepare("SELECT line_account_id, value FROM account_settings WHERE key = 'chat_friend_info'")
      .all() as Array<{ line_account_id: string; value: string }>;
  return { ...s, request, stored };
}

describe('chat friend-info display settings', () => {
  it('returns the show-everything defaults until an administrator saves settings', async () => {
    const s = setup();
    const res = await s.request('operator-key');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: DEFAULTS });
    expect(s.stored()).toEqual([]);
  });

  // createAuthTestDb seeds 'staff-key' as an admin; 'owner-key' is the API_KEY owner.
  it.each([['owner', 'owner-key'], ['admin', 'staff-key']])('lets the %s save normalized settings that strict staff can read', async (_role, token) => {
    const s = setup();
    const res = await s.request(token, 'PUT', {
      metadataMode: 'selected',
      metadataFields: [
        { key: ' company_name ', label: ' 会社名 ' },
        { key: 'phone_number' },
      ],
      showEmptyMetadata: true,
      tagMode: 'selected',
      tagIds: ['tag-follow', 'tag-booked', 'tag-follow'],
    });
    const saved = {
      metadataMode: 'selected',
      metadataFields: [
        { key: 'company_name', label: '会社名' },
        { key: 'phone_number', label: '' },
      ],
      showEmptyMetadata: true,
      tagMode: 'selected',
      tagIds: ['tag-follow', 'tag-booked'],
    };
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: saved });

    const read = await s.request('operator-key');
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({ success: true, data: saved });
    expect(s.stored().map((row) => row.line_account_id)).toEqual(['__global__']);
  });

  it('replaces the previous settings and fills omitted fields with defaults', async () => {
    const s = setup();
    await s.request('owner-key', 'PUT', { metadataMode: 'selected', metadataFields: [{ key: 'plan' }], tagMode: 'selected', tagIds: ['t1'] });
    const res = await s.request('owner-key', 'PUT', { tagMode: 'selected', tagIds: ['t2'] });
    expect(await res.json()).toEqual({ success: true, data: { ...DEFAULTS, tagMode: 'selected', tagIds: ['t2'] } });
    expect(s.stored()).toHaveLength(1);
  });

  it.each(['strict', 'legacy'] as const)('denies staff changes before touching settings (%s policy)', async (policy) => {
    const s = setup(policy);
    const res = await s.request('operator-key', 'PUT', { tagMode: 'selected', tagIds: ['t1'] });
    expect(res.status).toBe(403);
    expect(s.stored()).toEqual([]);
  });

  it('requires authentication for reads and writes', async () => {
    const s = setup();
    expect((await s.request('unknown-key')).status).toBe(401);
    expect((await s.request('unknown-key', 'PUT', DEFAULTS)).status).toBe(401);
    expect(s.stored()).toEqual([]);
  });

  it.each([
    ['a malformed body', '{bad', 'settings must be an object'],
    ['an array body', [], 'settings must be an object'],
    ['an unknown mode', { metadataMode: 'some' }, "metadataMode must be 'all' or 'selected'"],
    ['an unknown tag mode', { tagMode: 'none' }, "tagMode must be 'all' or 'selected'"],
    ['a non-boolean empty flag', { showEmptyMetadata: 'yes' }, 'showEmptyMetadata must be a boolean'],
    ['non-array fields', { metadataFields: 'plan' }, 'metadataFields must be an array'],
    ['a field without a key', { metadataFields: [{ label: 'Plan' }] }, 'each metadataFields entry needs a string key'],
    ['a blank key', { metadataFields: [{ key: '   ' }] }, 'metadata keys must not be empty'],
    ['a duplicated key', { metadataFields: [{ key: 'plan' }, { key: ' plan', label: 'Plan' }] }, 'metadata key "plan" is listed more than once'],
    ['a non-string label', { metadataFields: [{ key: 'plan', label: 1 }] }, 'metadata labels must be strings'],
    ['a long key', { metadataFields: [{ key: 'k'.repeat(101) }] }, 'metadata keys must be at most 100 characters'],
    ['a long label', { metadataFields: [{ key: 'plan', label: 'l'.repeat(51) }] }, 'metadata labels must be at most 50 characters'],
    ['too many fields', { metadataFields: Array.from({ length: 51 }, (_, i) => ({ key: `k${i}` })) }, 'metadataFields accepts at most 50 entries'],
    ['non-array tag IDs', { tagIds: 't1' }, 'tagIds must be an array'],
    ['an empty tag ID', { tagIds: ['t1', ''] }, 'tagIds must contain non-empty strings of at most 100 characters'],
    ['a long tag ID', { tagIds: ['t'.repeat(101)] }, 'tagIds must contain non-empty strings of at most 100 characters'],
    ['a non-string tag ID', { tagIds: [1] }, 'tagIds must contain non-empty strings of at most 100 characters'],
    ['too many tag IDs', { tagIds: Array.from({ length: 501 }, (_, i) => `t${i}`) }, 'tagIds accepts at most 500 entries'],
  ])('rejects %s without saving', async (_name, body, error) => {
    const s = setup();
    const res = await s.request('owner-key', 'PUT', body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ success: false, error });
    expect(s.stored()).toEqual([]);
  });

  it('falls back to the defaults when the stored value can no longer be read', async () => {
    const s = setup();
    s.sql
      .prepare("INSERT INTO account_settings (id, line_account_id, key, value) VALUES ('x', '__global__', 'chat_friend_info', ?)")
      .run('{"metadataMode":"legacy-mode"}');
    const res = await s.request('operator-key');
    expect(await res.json()).toEqual({ success: true, data: DEFAULTS });
  });
});
