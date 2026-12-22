import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { Hono } from 'hono';
import { sqliteD1 } from '../test-support/sqlite-d1.js';
import { templates } from './templates.js';
import type { Env } from '../index.js';

const schema = readFileSync(new URL('../../../../packages/db/bootstrap.sql', import.meta.url), 'utf8');

describe('GET /api/templates/:id/usages', () => {
  let fixture: ReturnType<typeof sqliteD1>;

  beforeEach(() => {
    fixture = sqliteD1();
    fixture.sqlite.exec(schema);
    fixture.sqlite.exec(
      "INSERT INTO templates(id,name,message_type,message_content) VALUES('tpl-1','Welcome','text','hi'),('tpl-2','Other','text','yo')",
    );
  });
  afterEach(() => { fixture.sqlite.close(); });

  function addAutomation(id: string, actions: unknown, createdAt: string, isActive = 1) {
    fixture.sqlite
      .prepare('INSERT INTO automations(id,name,event_type,actions,is_active,created_at) VALUES(?,?,?,?,?,?)')
      .run(id, `Automation ${id}`, 'friend_add', JSON.stringify(actions), isActive, createdAt);
  }

  function request(path: string, init?: RequestInit) {
    const app = new Hono<Env>();
    app.route('/', templates);
    return app.request(path, init, { DB: fixture.db } as Env['Bindings']);
  }

  it('returns the automations that block DELETE, with their active state', async () => {
    addAutomation('a', [{ type: 'send_message', params: { template_id: 'tpl-1' } }], '2026-01-01', 0);
    addAutomation('b', [
      { type: 'add_tag', params: { tagId: 'tag-1' } },
      { type: 'send_message', params: { template_id: 'tpl-1' } },
    ], '2026-01-02');
    addAutomation('c', [{ type: 'send_message', params: { template_id: 'tpl-2' } }], '2026-01-03');

    const res = await request('/api/templates/tpl-1/usages');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      data: {
        autoReplies: [],
        automations: [
          { id: 'b', name: 'Automation b', eventType: 'friend_add', isActive: true },
          { id: 'a', name: 'Automation a', eventType: 'friend_add', isActive: false },
        ],
        scenarioSteps: [],
      },
    });

    const del = await request('/api/templates/tpl-1', { method: 'DELETE' });
    expect(del.status).toBe(409);
  });

  it('keeps the auto reply and scenario step entries as they were', async () => {
    fixture.sqlite.exec(`
      INSERT INTO auto_replies(id,keyword,response_content,template_id,line_account_id) VALUES('ar-1','hello','hi','tpl-1',NULL);
      INSERT INTO scenarios(id,name,trigger_type) VALUES('sc-1','Onboarding','manual');
      INSERT INTO scenario_steps(id,scenario_id,step_order,message_type,message_content,template_id) VALUES('st-1','sc-1',1,'text','hi','tpl-1');
    `);

    const res = await request('/api/templates/tpl-1/usages');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      data: {
        autoReplies: [{ id: 'ar-1', keyword: 'hello', lineAccountId: null }],
        automations: [],
        scenarioSteps: [{ scenarioId: 'sc-1', scenarioName: 'Onboarding', stepId: 'st-1', stepOrder: 1 }],
      },
    });
  });

  it('returns 404 for an unknown template', async () => {
    const res = await request('/api/templates/missing/usages');
    expect(res.status).toBe(404);
  });
});
