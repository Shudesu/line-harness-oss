import { createAuthorizedRouter } from '../middleware/authorized-router.js';
import { machineScopeAllowed } from '../middleware/scopes.js';
import type { Env } from '../index.js';

export const journeyState = createAuthorizedRouter<Env>();
const validId = (value: string | undefined): value is string => !!value && /^[a-zA-Z0-9_-]{1,200}$/.test(value);
type TagCheck = { id: string; exists: number; attached: number };
type StateRow = {
  id: string; line_account_id: string; is_following: number; account_active: number;
  user_id: string | null; ig_igsid: string | null; tags: string;
};

// These routes are mounted after the shared authentication middleware. No LINE
// requests, content reads, writes, image-based identity inference or tag creation.
// 取れる人を必要な分に限る: 読み取り権限(read/write)の連携キー、または人の owner/admin だけ。
// send/admin だけの連携キー、messages:read など範囲指定のキー、一般スタッフは 403。
journeyState.use('/api/journey/*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  const staff = c.get('staff');
  if (!staff) return c.json({ success: false, error: 'Unauthorized' }, 401);
  const allowed = staff.machine
    ? machineScopeAllowed(staff.machine, 'read')
    : staff.apiScopes == null && (staff.role === 'owner' || staff.role === 'admin');
  if (!allowed) return c.json({ success: false, error: 'insufficient_scope', required: 'read' }, 403);
  await next();
});

journeyState.get('/api/journey/accounts', async (c) => {
  try {
    const rows = await c.env.DB.prepare('SELECT id, name, is_active FROM line_accounts ORDER BY id LIMIT 101')
      .all<{ id: string; name: string; is_active: number }>();
    if (rows.results.length > 100) return c.json({ success: false, error: 'account_limit_exceeded' }, 409);
    return c.json({ success: true, data: { version: 1, accounts: rows.results.map(r => ({ id: r.id, name: r.name, active: r.is_active === 1 })) } });
  } catch {
    return c.json({ success: false, error: 'journey_state_unavailable' }, 503);
  }
});

journeyState.get('/api/journey/friends/:id', async (c) => {
  const friendId = c.req.param('id'), accountId = c.req.query('lineAccountId');
  const tagIds = c.req.queries('excludeTagId') ?? [];
  if (!validId(friendId) || !validId(accountId) || tagIds.length > 20 || !tagIds.every(validId) || new Set(tagIds).size !== tagIds.length) {
    return c.json({ success: false, error: 'invalid_journey_query' }, 400);
  }
  try {
    // One statement gives a consistent observation of account, identity and tags.
    // Even an existing friend outside the selected account looks not found.
    const row = await c.env.DB.prepare(`SELECT f.id, f.line_account_id, f.is_following,
      a.is_active AS account_active, u.id AS user_id, f.ig_igsid,
      (SELECT json_group_array(json_object('id', requested.value,
        'exists', t.id IS NOT NULL,
        'attached', EXISTS(SELECT 1 FROM friend_tags ft WHERE ft.friend_id=f.id AND ft.tag_id=t.id)))
       FROM json_each(?) requested LEFT JOIN tags t ON t.id=requested.value) AS tags
      FROM friends f JOIN line_accounts a ON a.id=f.line_account_id
      LEFT JOIN users u ON u.id=f.user_id
      WHERE f.id=? AND f.line_account_id=?`).bind(JSON.stringify(tagIds), friendId, accountId).first<StateRow>();
    if (!row) return c.json({ success: false, error: 'friend_not_found' }, 404);
    const tags = (JSON.parse(row.tags) as TagCheck[]).map(t => ({ id: t.id, state: !t.exists ? 'unknown_tag' : t.attached ? 'present' : 'absent' }));
    const reasons: string[] = [];
    if (row.is_following !== 1) reasons.push('not_following');
    if (row.account_active !== 1) reasons.push('account_inactive');
    if (tags.some(t => t.state === 'present')) reasons.push('exclusion_tag_present');
    const exclusion = reasons.length ? 'exclude' : !tags.length || tags.some(t => t.state === 'unknown_tag') ? 'review' : 'no_matching_tag';
    return c.json({ success: true, data: {
      version: 1, observedAt: Date.now(), subject: { friendId: row.id, lineAccountId: row.line_account_id },
      following: row.is_following === 1, accountActive: row.account_active === 1,
      links: {
        // A stored association is evidence, not a global identity guarantee. IDs
        // are local to this workspace / provider account; never merge by image.
        sharedLineUser: row.user_id ? { id: row.user_id, source: 'friends.user_id', scope: 'workspace' } : null,
        instagram: row.ig_igsid ? { id: row.ig_igsid, source: 'friends.ig_igsid', scope: 'stored_pair_only' } : null,
        // Legacy X flows retain a mutable username, not the immutable X user ID.
        x: null,
      },
      tags, exclusion: { state: exclusion, reasons, scope: 'selected_friend_only' },
      purchase: 'unknown', authorizationToSend: false,
    } });
  } catch {
    // Missing columns in old installations and DB failures are not empty state.
    return c.json({ success: false, error: 'journey_state_unavailable' }, 503);
  }
});
