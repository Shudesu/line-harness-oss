import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { Hono } from 'hono';
import { sqliteD1 } from '../test-support/sqlite-d1.js';
import { authMiddleware } from '../middleware/auth.js';
import { journeyState } from './journey-state.js';
import { requiredMachineScope } from '../middleware/scopes.js';
import { createMachineKey } from '@line-crm/db';
import type { Env } from '../index.js';

let store: ReturnType<typeof sqliteD1>, app: Hono<Env>;
beforeEach(() => {
  store = sqliteD1();
  store.sqlite.exec(readFileSync(new URL('../../../../packages/db/bootstrap.sql', import.meta.url), 'utf8'));
  store.sqlite.exec(`INSERT INTO line_accounts(id,channel_id,name,channel_access_token,channel_secret) VALUES
    ('a','channel-a','Account A','do-not-return','secret'),('b','channel-b','Account B','do-not-return','secret');
    INSERT INTO users(id) VALUES('shared-user');
    INSERT INTO friends(id,line_user_id,line_account_id,user_id,ig_igsid,display_name,picture_url,metadata) VALUES
    ('f1','line-private-1','a','shared-user','ig-pair','private name','same-avatar','{"x_username":"mutable-handle","secret":"private"}'),
    ('f2','line-private-2','b','shared-user',NULL,'private other','same-avatar','{}');
    INSERT INTO tags(id,name) VALUES('purchase','purchased_product'),('other','unrelated');
    INSERT INTO friend_tags(friend_id,tag_id) VALUES('f2','purchase');`);
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No network'));
  app = new Hono<Env>();
  app.use('*', authMiddleware); app.route('/', journeyState);
});
afterEach(() => { store.sqlite.close(); vi.restoreAllMocks(); });
async function read(path = '/api/journey/friends/f1?lineAccountId=a&excludeTagId=purchase', authorized = true) {
  const res = await app.request(path, { headers: authorized ? { Authorization: 'Bearer synthetic-owner-key' } : {} },
    { DB: store.db, API_KEY: 'synthetic-owner-key' } as Env['Bindings']);
  expect(globalThis.fetch).not.toHaveBeenCalled();
  return res as Omit<Response, 'json'> & { json(): Promise<{ data: {
    observedAt: number; links: unknown; exclusion: { state: string; reasons: string[] };
    purchase: string; authorizationToSend: boolean;
  } }> };
}
describe('minimal account-bound journey observations', () => {
  it('requires authentication and has no cacheable customer response', async () => {
    expect((await read(undefined, false)).status).toBe(401);
    expect((await read()).headers.get('Cache-Control')).toBe('no-store');
  });
  it('lists accounts without provider calls or secrets', async () => {
    const res = await read('/api/journey/accounts');
    expect(await res.json()).toEqual({ success: true, data: { version: 1, accounts: [
      { id: 'a', name: 'Account A', active: true }, { id: 'b', name: 'Account B', active: true },
    ] } });
  });
  it('returns stored local pair evidence, not mutable handles, inferred matches or content', async () => {
    const body = await (await read()).json();
    expect(body.data).toMatchObject({ subject: { friendId: 'f1', lineAccountId: 'a' }, links: {
      sharedLineUser: { id: 'shared-user', source: 'friends.user_id', scope: 'workspace' },
      instagram: { id: 'ig-pair', source: 'friends.ig_igsid', scope: 'stored_pair_only' }, x: null,
    }, tags: [{ id: 'purchase', state: 'absent' }], purchase: 'unknown', authorizationToSend: false,
    exclusion: { state: 'no_matching_tag', scope: 'selected_friend_only' } });
    expect(body.data.observedAt).toBeGreaterThan(Date.now() - 1000);
    expect(JSON.stringify(body)).not.toMatch(/private|avatar|mutable-handle|unrelated|line-private/);
    expect(Object.keys(body.data).sort()).toEqual(['accountActive','authorizationToSend','exclusion','following','links','observedAt','purchase','subject','tags','version']);
  });
  it.each(['b', 'unknown'])('does not reveal a friend in the wrong account %s', async (account) => {
    const res = await read(`/api/journey/friends/f1?lineAccountId=${account}`);
    expect(res.status).toBe(404); expect(await res.json()).toEqual({ success: false, error: 'friend_not_found' });
  });
  it('uses only the selected friend for exclusions, even with a shared user and image', async () => {
    expect((await (await read()).json()).data.exclusion.state).toBe('no_matching_tag');
    const body = await (await read('/api/journey/friends/f2?lineAccountId=b&excludeTagId=purchase')).json();
    expect(body.data.exclusion).toMatchObject({ state: 'exclude', reasons: ['exclusion_tag_present'] });
    expect(body.data.purchase).toBe('unknown');
  });
  it.each(['', '&excludeTagId=missing'])('does not treat missing policy or unknown tag as permission: %s', async (suffix) => {
    const body = await (await read(`/api/journey/friends/f1?lineAccountId=a${suffix}`)).json();
    expect(body.data.exclusion.state).toBe('review');
    expect(body.data.authorizationToSend).toBe(false);
  });
  it('observes current block and account status instead of trusting an earlier response', async () => {
    await read();
    store.sqlite.exec("UPDATE friends SET is_following=0 WHERE id='f1'; UPDATE line_accounts SET is_active=0 WHERE id='a'");
    expect((await (await read()).json()).data.exclusion).toMatchObject({ state: 'exclude', reasons: ['not_following','account_inactive'] });
  });
  it('does not invent user linkage from a shared avatar or a dangling user ID', async () => {
    store.sqlite.exec("UPDATE friends SET user_id='missing', ig_igsid=NULL WHERE id='f1'");
    expect((await (await read()).json()).data.links).toEqual({ sharedLineUser: null, instagram: null, x: null });
  });
  it.each(['', '?lineAccountId=a&excludeTagId=x&excludeTagId=x', '?lineAccountId=a&excludeTagId=%27',
    '?lineAccountId=a' + Array.from({length:21}, (_,i) => '&excludeTagId=t'+i).join('')])('rejects invalid/unbounded queries %s', async (query) => {
    expect((await read('/api/journey/friends/f1'+query)).status).toBe(400);
  });
  it('fails closed when the schema or database is unavailable', async () => {
    const original = store.db.prepare.bind(store.db);
    vi.spyOn(store.db, 'prepare').mockImplementation(sql => { if (sql.includes('json_each')) throw new Error('private database detail'); return original(sql); });
    const res = await read();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ success: false, error: 'journey_state_unavailable' });
  });
});

describe('who may read journey state (key scope check)', () => {
  type Staff = { id: string; name: string; role: 'owner' | 'admin' | 'staff'; machine?: { type: 'machine'; id: string; scopes: string[] }; apiScopes?: string[] | null };
  async function readAs(staff: Staff | null, path = '/api/journey/accounts') {
    const a = new Hono<Env>();
    a.use('*', async (c, next) => { if (staff) c.set('staff', staff as never); await next(); });
    a.route('/', journeyState);
    return a.request(path, {}, { DB: store.db } as Env['Bindings']);
  }
  const machine = (...scopes: string[]): Staff => ({ id: 'k', name: 'k', role: 'staff', machine: { type: 'machine', id: 'k', scopes } });
  it('allows read and write machine keys, and owner/admin humans', async () => {
    expect((await readAs(machine('read'))).status).toBe(200);
    expect((await readAs(machine('write'))).status).toBe(200);
    expect((await readAs({ id: 'o', name: 'o', role: 'owner' })).status).toBe(200);
    expect((await readAs({ id: 'a', name: 'a', role: 'admin' })).status).toBe(200);
  });
  it.each([
    ['send-only key', machine('send')],
    ['admin-only key', machine('admin')],
    ['keyless-scope key', machine()],
    ['messages:read scoped key', { id: 's', name: 's', role: 'staff' as const, apiScopes: ['messages:read'] }],
    ['plain staff', { id: 's', name: 's', role: 'staff' as const }],
    ['admin with scoped key', { id: 's', name: 's', role: 'admin' as const, apiScopes: ['messages:read'] }],
  ])('denies %s with 403 and no data', async (_n, staff) => {
    const res = await readAs(staff as Staff);
    expect(res.status).toBe(403);
    expect(JSON.stringify(await res.json())).not.toContain('Account A');
    expect((await readAs(staff as Staff, '/api/journey/friends/f1?lineAccountId=a')).status).toBe(403);
  });
  it('returns 401 without a principal', async () => {
    expect((await readAs(null)).status).toBe(401);
  });
  it('machine-key route table lists only these two GET routes as read', () => {
    expect(requiredMachineScope('GET', '/api/journey/accounts')).toBe('read');
    expect(requiredMachineScope('GET', '/api/journey/friends/:id')).toBe('read');
    expect(requiredMachineScope('POST', '/api/journey/accounts')).toBeNull();
    expect(requiredMachineScope('GET', '/api/journey/resolve-recipient')).toBeNull();
  });
});

describe('real Bearer machine keys through shared authentication', () => {
  const authApp = () => { const a = new Hono<Env>(); a.use('*', authMiddleware); a.route('/', journeyState); return a; };
  const call = (token: string, path: string) =>
    authApp().request(path, { headers: { Authorization: 'Bearer ' + token } }, { DB: store.db, API_KEY: 'synthetic-owner-key' } as Env['Bindings']);
  const paths = ['/api/journey/accounts', '/api/journey/friends/f1?lineAccountId=a&excludeTagId=purchase'];
  const mint = async (scopes: ('read' | 'write' | 'send' | 'admin')[]) =>
    (await createMachineKey(store.db, { name: 'test', scopes, createdBy: null, expiresAt: null })).token;
  it.each([['read'], ['write']] as const)('%s key reads both routes', async (scope) => {
    const token = await mint([scope]);
    for (const p of paths) expect((await call(token, p)).status).toBe(200);
  });
  it.each([['send'], ['admin']] as const)('%s-only key is refused on both routes', async (scope) => {
    const token = await mint([scope]);
    for (const p of paths) {
      const res = await call(token, p);
      expect(res.status).toBe(403);
      expect(JSON.stringify(await res.json())).not.toContain('Account A');
    }
  });
  it('a revoked key is refused', async () => {
    const token = await mint(['read']);
    store.sqlite.exec("UPDATE machine_keys SET revoked_at=strftime('%s','now')");
    for (const p of paths) expect((await call(token, p)).status).toBe(401);
  });
  it('a key that does not exist is refused', async () => {
    for (const p of paths) expect((await call('lhk_not-a-real-key', p)).status).toBe(401);
  });
});
