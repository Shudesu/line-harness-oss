import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { Hono } from 'hono';
import { sqliteD1 } from '../test-support/sqlite-d1.js';
import { autoReplies } from './auto-replies.js';
import type { Env } from '../index.js';

const schema = readFileSync(new URL('../../../../packages/db/bootstrap.sql', import.meta.url), 'utf8');

describe('POST /api/auto-replies', () => {
  let fixture: ReturnType<typeof sqliteD1>;

  beforeEach(() => {
    fixture = sqliteD1();
    fixture.sqlite.exec(schema);
  });
  afterEach(() => { fixture.sqlite.close(); });

  it.each([
    { name: 'creates an inactive rule when isActive is false', input: { isActive: false }, expected: false },
    { name: 'creates an active rule when isActive is true', input: { isActive: true }, expected: true },
    { name: 'defaults to active when isActive is omitted', input: {}, expected: true },
  ])('$name', async ({ input, expected }) => {
    const app = new Hono<Env>();
    app.route('/', autoReplies);
    const res = await app.request('/api/auto-replies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keyword: 'test', responseContent: 'hi', ...input }),
    }, { DB: fixture.db } as Env['Bindings']);

    expect(res.status).toBe(201);
    const { data } = await res.json() as { data: { id: string; isActive: boolean } };
    expect(data.isActive).toBe(expected);
    expect(fixture.sqlite.prepare('SELECT is_active FROM auto_replies WHERE id = ?').get(data.id))
      .toEqual({ is_active: expected ? 1 : 0 });
  });
});
