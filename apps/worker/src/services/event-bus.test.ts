import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import type { Friend, LineAccount } from '@line-crm/db';
import { runWithOutboundConfig } from '../lib/outbound-url.js';
import { fireEvent, fireOutgoingWebhooks } from './event-bus.js';

interface CapturedInsert {
  sql: string;
  binds: unknown[];
}

function fakeDb(opts: {
  friend?: { line_user_id: string } & Partial<Friend>;
  account?: Pick<LineAccount, 'liff_id'>;
  capturedInserts: CapturedInsert[];
}): D1Database {
  return {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          if (sql.includes('INSERT INTO messages_log')) {
            opts.capturedInserts.push({ sql, binds: args });
          }
          return this;
        },
        async all<T>(): Promise<{ results: T[] }> {
          return { results: [] };
        },
        async first<T>(): Promise<T | null> {
          if (sql.includes('FROM friends WHERE id')) {
            return (opts.friend ?? null) as T | null;
          }
          if (sql.includes('FROM line_accounts WHERE id')) {
            return (opts.account ?? null) as T | null;
          }
          return null;
        },
        async run(): Promise<{ success: true }> {
          return { success: true };
        },
      };
    },
  } as unknown as D1Database;
}

vi.mock('@line-crm/db', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@line-crm/db');
  return {
    ...actual,
    getActiveOutgoingWebhooksByEvent: vi.fn().mockResolvedValue([]),
    applyScoring: vi.fn().mockResolvedValue(undefined),
    getActiveAutomationsByEvent: vi.fn(),
    createAutomationLog: vi.fn().mockResolvedValue(undefined),
    getActiveNotificationRulesByEvent: vi.fn().mockResolvedValue([]),
    createNotification: vi.fn().mockResolvedValue(undefined),
    addTagToFriend: vi.fn().mockResolvedValue(undefined),
    removeTagFromFriend: vi.fn().mockResolvedValue(undefined),
    enrollFriendInScenario: vi.fn().mockResolvedValue(undefined),
    jstNow: () => '2026-05-08T00:00:00.000+09:00',
    getFriendScore: vi.fn().mockResolvedValue(0),
    getTemplateById: vi.fn().mockResolvedValue(null),
  };
});

vi.mock('@line-crm/line-sdk', () => {
  return {
    LineClient: vi.fn().mockImplementation(() => ({
      replyMessage: vi.fn().mockResolvedValue(undefined),
      pushMessage: vi.fn().mockResolvedValue(undefined),
    })),
  };
});

vi.mock('./ad-conversion.js', () => ({
  sendAdConversions: vi.fn().mockResolvedValue(undefined),
}));

describe('fireEvent — send_message action logging', () => {
  let captured: CapturedInsert[];

  beforeEach(async () => {
    captured = [];
    const db = await import('@line-crm/db');
    (db.getActiveAutomationsByEvent as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue([
      {
        id: 'auto-1',
        line_account_id: 'acc-1',
        conditions: JSON.stringify({ keyword: 'コスト比較' }),
        actions: JSON.stringify([
          {
            type: 'send_message',
            params: {
              messageType: 'flex',
              content: '{"type":"bubble","body":{"type":"box","layout":"vertical","contents":[{"type":"text","text":"hi"}]}}',
              altText: 'hi',
            },
          },
        ]),
      },
    ]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('logs flex outgoing message to messages_log when send_message fires via reply', async () => {
    const db = fakeDb({
      friend: { line_user_id: 'U_test' },
      capturedInserts: captured,
    });
    await fireEvent(
      db,
      'message_received',
      {
        friendId: 'friend-1',
        eventData: { text: 'コスト比較', matched: true },
        replyToken: 'reply-token-xyz',
      },
      'channel-token',
      'acc-1',
    );

    expect(captured).toHaveLength(1);
    const insert = captured[0];
    expect(insert.sql).toContain('INSERT INTO messages_log');
    // bind order: id, friendId, messageType, content, deliveryType, source, lineAccountId, createdAt
    expect(insert.binds[1]).toBe('friend-1');
    expect(insert.binds[2]).toBe('flex');
    expect(insert.binds[4]).toBe('reply');
    expect(insert.binds[5]).toBe('automation');
    expect(insert.binds[6]).toBe('acc-1');
  });

  it('logs delivery_type=push when no replyToken provided', async () => {
    const db = fakeDb({
      friend: { line_user_id: 'U_test' },
      capturedInserts: captured,
    });
    await fireEvent(
      db,
      'message_received',
      {
        friendId: 'friend-1',
        eventData: { text: 'コスト比較', matched: true },
      },
      'channel-token',
      'acc-1',
    );

    expect(captured).toHaveLength(1);
    expect(captured[0].binds[4]).toBe('push');
  });

  it('logs even when text message (not flex) is sent', async () => {
    const db = await import('@line-crm/db');
    (db.getActiveAutomationsByEvent as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue([
      {
        id: 'auto-2',
        line_account_id: null,
        conditions: JSON.stringify({}),
        actions: JSON.stringify([
          {
            type: 'send_message',
            params: { messageType: 'text', content: 'hello' },
          },
        ]),
      },
    ]);

    const dbFake = fakeDb({
      friend: { line_user_id: 'U_test' },
      capturedInserts: captured,
    });
    await fireEvent(
      dbFake,
      'tag_added',
      { friendId: 'friend-1', eventData: {} },
      'channel-token',
      null,
    );

    expect(captured).toHaveLength(1);
    expect(captured[0].binds[2]).toBe('text');
    expect(captured[0].binds[3]).toBe('hello');
    expect(captured[0].binds[6]).toBe(null);
  });

  it('resolves params.template_id via templates table when set', async () => {
    const db = await import('@line-crm/db');
    (db.getActiveAutomationsByEvent as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue([
      {
        id: 'auto-tpl',
        line_account_id: null,
        conditions: JSON.stringify({}),
        actions: JSON.stringify([
          {
            type: 'send_message',
            params: {
              template_id: 'tpl-1',
              // content / messageType を空にして template 経由 resolve を強制
            },
          },
        ]),
      },
    ]);
    (db.getTemplateById as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue({
      id: 'tpl-1',
      name: 'test-tpl',
      category: 'general',
      message_type: 'flex',
      message_content: '{"type":"bubble","body":{"type":"box","layout":"vertical","contents":[{"type":"text","text":"from-template"}]}}',
      created_at: '2026-05-08T00:00:00.000+09:00',
      updated_at: '2026-05-08T00:00:00.000+09:00',
    });

    const dbFake = fakeDb({
      friend: { line_user_id: 'U_test' },
      capturedInserts: captured,
    });
    await fireEvent(
      dbFake,
      'manual_test',
      { friendId: 'friend-1', eventData: {} },
      'channel-token',
      null,
    );

    expect(captured).toHaveLength(1);
    // log には template から取得した messageType / content が記録される
    expect(captured[0].binds[2]).toBe('flex');
    expect(String(captured[0].binds[3])).toContain('from-template');
  });
});

describe('fireEvent — send_message template variables', () => {
  const friend = {
    id: 'friend-1',
    line_user_id: 'U_test',
    display_name: '山田 "Taro"\n太郎',
    user_id: null,
    metadata: '{"plan":"gold"}',
  };

  async function send(
    params: Record<string, string>,
    opts: Omit<Parameters<typeof fakeDb>[0], 'capturedInserts'> = { friend },
  ) {
    const db = await import('@line-crm/db');
    vi.mocked(db.getActiveAutomationsByEvent).mockResolvedValue([
      {
        id: 'auto-vars',
        line_account_id: 'acc-1',
        conditions: '{}',
        actions: JSON.stringify([{ type: 'send_message', params }]),
      } as never,
    ]);
    const captured: CapturedInsert[] = [];
    await fireEvent(
      fakeDb({ ...opts, capturedInserts: captured }),
      'message_received',
      { friendId: 'friend-1', eventData: { text: 'hi' } },
      'channel-token',
      'acc-1',
    );
    const { LineClient } = await import('@line-crm/line-sdk');
    const client = vi.mocked(LineClient).mock.results[0].value;
    expect(client.pushMessage).toHaveBeenCalledOnce();
    return { message: client.pushMessage.mock.calls[0][1][0], logged: captured[0].binds[3] };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('expands variables in inline text and logs the expanded body', async () => {
    const { message, logged } = await send({
      messageType: 'text',
      content: '{{name}}さん {{friend_id}} {{metadata.plan}}',
    });

    const text = '山田 "Taro"\n太郎さん friend-1 gold';
    expect(message).toEqual({ type: 'text', text });
    expect(logged).toBe(text);
  });

  it('keeps a flex template valid JSON and drops texts left empty', async () => {
    const db = await import('@line-crm/db');
    vi.mocked(db.getTemplateById).mockResolvedValueOnce({
      id: 'tpl-1',
      message_type: 'flex',
      message_content: JSON.stringify({
        type: 'bubble',
        body: {
          type: 'box',
          layout: 'vertical',
          contents: [
            { type: 'text', text: '{{name}}さん' },
            { type: 'text', text: '{{metadata.unknown}}' },
            { type: 'text', contents: [{ type: 'span', text: '{{metadata.plan}}' }] },
          ],
        },
      }),
    } as never);

    const { message, logged } = await send({ template_id: 'tpl-1' });

    const text = '山田 "Taro"\n太郎さん';
    expect(message.type).toBe('flex');
    expect(message.altText).toBe(text);
    expect(message.contents.body.contents).toEqual([
      { type: 'text', text },
      { type: 'text', contents: [{ type: 'span', text: 'gold' }] },
    ]);
    expect(JSON.parse(String(logged))).toEqual(message.contents);
  });

  it('builds auth_url and form_url from the worker URL and the sending account', async () => {
    const content = '{{auth_url:ch-2}} {{form_url:form-1}}';
    const opts = {
      friend: { ...friend, user_id: 'uuid-1' },
      account: { liff_id: 'liff-abc' },
    };
    const expected = (origin: string) =>
      `${origin}/auth/line?account=ch-2&ref=cross-link&uid=uuid-1 https://liff.line.me/liff-abc?page=form&id=form-1`;

    const configured = await runWithOutboundConfig(
      { WORKER_URL: 'https://worker.example' },
      () => send({ content }, opts),
      'https://request.example',
    );
    expect(configured.message.text).toBe(expected('https://worker.example'));

    vi.clearAllMocks();
    const fallback = await runWithOutboundConfig({}, () => send({ content }, opts), 'https://request.example');
    expect(fallback.message.text).toBe(expected('https://request.example'));
  });

  it('sends a flex body without variables as is', async () => {
    const contents = {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        contents: [{ type: 'text', contents: [{ type: 'span', text: 'a,, b' }] }],
      },
    };

    const { message } = await send({ messageType: 'flex', content: JSON.stringify(contents) });

    expect(message.contents).toEqual(contents);
  });
});

describe('legacy tag actions', () => {
  it('executes flat and canonical tags and records invalid actions as failures', async () => {
    vi.clearAllMocks();
    const helpers = await import('@line-crm/db');
    vi.mocked(helpers.getActiveAutomationsByEvent).mockResolvedValue([{
      id: 'legacy', line_account_id: null, conditions: '{}',
      actions: JSON.stringify([{ type: 'add_tag', tagId: 'one' }, { type: 'add_tag', params: { tagId: 'two' } }, { type: 'remove_tag' }]),
    } as any]);
    // main attaches tags through attachTagAndFireSideEffects (INSERT OR IGNORE
    // INTO friend_tags) instead of addTagToFriend, so assert on that write.
    const base = fakeDb({ capturedInserts: [] });
    const tagWrites: unknown[][] = [];
    const db = {
      prepare(sql: string) {
        const stmt = base.prepare(sql);
        if (!sql.includes('INTO friend_tags')) return stmt;
        return { ...stmt, bind(...args: unknown[]) { tagWrites.push(args); return stmt; } };
      },
    } as unknown as D1Database;
    await fireEvent(db, 'follow', { friendId: 'f' });
    expect(tagWrites.map((binds) => binds.slice(0, 2))).toEqual([['f', 'one'], ['f', 'two']]);
    expect(helpers.removeTagFromFriend).not.toHaveBeenCalled();
    expect(helpers.createAutomationLog).toHaveBeenCalledWith(db, expect.objectContaining({
      status: 'partial',
      actionsResult: JSON.stringify([
        { action: 'add_tag', success: true },
        { action: 'add_tag', success: true },
        { action: 'remove_tag', success: false, error: 'action.tagId is required' },
      ]),
    }));
  });
});

describe('outbound webhook policy reaches event dispatch', () => {
  beforeEach(async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
    const db = await import('@line-crm/db');
    vi.mocked(db.getActiveOutgoingWebhooksByEvent).mockResolvedValue([]);
    vi.mocked(db.getActiveAutomationsByEvent).mockResolvedValue([{
      id: 'outbound', name: 'Outbound', event_type: 'message_received', conditions: '{}',
      actions: JSON.stringify([{ type: 'send_webhook', params: { url: 'https://127.0.0.1/path' } }]),
      line_account_id: null, is_active: 1,
    } as never]);
    vi.mocked(db.createAutomationLog).mockClear();
  });
  afterEach(() => vi.unstubAllGlobals());
  it('enforce refuses automation sends despite untrusted payload policy fields', async () => {
    const db = await import('@line-crm/db');
    await runWithOutboundConfig({ OUTBOUND_URL_POLICY: 'enforce' }, () => fireEvent(fakeDb({capturedInserts:[]}), 'message_received', { eventData: { OUTBOUND_URL_POLICY: 'off' } }));
    expect(fetch).not.toHaveBeenCalled();
    expect(db.createAutomationLog).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ status: 'failed', actionsResult: expect.stringContaining('webhook_url_invalid') }));
  });
  it('warn retains existing delivery and uses a bounded, non-redirecting fetch', async () => {
    await runWithOutboundConfig({ OUTBOUND_URL_POLICY: 'warn' }, () => fireEvent(fakeDb({capturedInserts:[]}), 'message_received', {}));
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith('https://127.0.0.1/path', expect.objectContaining({ redirect: 'manual', signal: expect.any(AbortSignal) }));
  });
  it('applies the same policy to ordinary outgoing webhooks', async () => {
    const delivered = await runWithOutboundConfig({ OUTBOUND_URL_POLICY: 'enforce' }, () => fireOutgoingWebhooks(fakeDb({capturedInserts:[]}), 'event', {}, [{ id:'wh', url:'https://127.0.0.1/path', secret:'s'.repeat(32) } as never]));
    expect(delivered).toBe(0); expect(fetch).not.toHaveBeenCalled();
  });
});
