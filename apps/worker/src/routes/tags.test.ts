import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { sqliteD1 } from '../test-support/sqlite-d1.js';
import { tags } from './tags.js';

const schema = readFileSync(new URL('../../../../packages/db/bootstrap.sql', import.meta.url), 'utf8');

describe('PUT /api/tags/:id', () => {
  let fixture: ReturnType<typeof sqliteD1>;
  let app: Hono;
  beforeEach(() => {
    fixture = sqliteD1();
    fixture.sqlite.exec(schema);
    fixture.sqlite.exec(
      "INSERT INTO friends(id,line_user_id,display_name) VALUES('friend-a','line-friend-a','Synthetic A')",
    );
    fixture.sqlite.exec(
      "INSERT INTO tags(id,name,color) VALUES('tag-1','Buyer','#112233'),('tag-2','Other','#445566')",
    );
    fixture.sqlite.exec(
      "INSERT INTO friend_tags(friend_id,tag_id) VALUES('friend-a','tag-1')",
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});
    app = new Hono();
    app.route('/', tags);
  });
  afterEach(() => {
    fixture.sqlite.close();
    vi.restoreAllMocks();
  });

  async function put(id: string, body: unknown) {
    const response = await app.request(
      `/api/tags/${id}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      { DB: fixture.db },
    );
    return { status: response.status, json: await response.json() as any };
  }

  it('renames a tag in place and keeps friend assignments', async () => {
    const { status, json } = await put('tag-1', { name: '  購入者  ' });
    expect(status).toBe(200);
    expect(json.data).toMatchObject({ id: 'tag-1', name: '購入者', color: '#112233' });
    const row = fixture.sqlite
      .prepare("SELECT count(*) AS n FROM friend_tags WHERE friend_id='friend-a' AND tag_id='tag-1'")
      .get() as { n: number };
    expect(row.n).toBe(1);
  });

  it('recolors without touching the name', async () => {
    const { status, json } = await put('tag-1', { color: '#FF0000' });
    expect(status).toBe(200);
    expect(json.data).toMatchObject({ name: 'Buyer', color: '#FF0000' });
  });

  it('returns 409 when the new name is already used by another tag', async () => {
    const { status, json } = await put('tag-1', { name: 'Other' });
    expect(status).toBe(409);
    expect(json.error).toBe('tag name already exists');
  });

  it('returns 404 for an unknown tag', async () => {
    const { status } = await put('missing', { name: 'New' });
    expect(status).toBe(404);
  });

  it('rejects empty updates and blank values', async () => {
    expect((await put('tag-1', {})).status).toBe(400);
    expect((await put('tag-1', { name: '   ' })).status).toBe(400);
    expect((await put('tag-1', { color: '' })).status).toBe(400);
    expect((await put('tag-1', { name: 42 })).status).toBe(400);
  });
});
