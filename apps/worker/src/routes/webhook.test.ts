import { describe, expect, test, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';

const lineClientMocks = vi.hoisted(() => ({
  getProfile: vi.fn(),
  replyMessage: vi.fn(),
  pushMessage: vi.fn(),
}));

// Stub the DB graph — these tests focus on webhook guard behavior and the
// first-contact friend registration path without touching real D1/LINE.
vi.mock('@line-crm/db', () => ({
  upsertFriend: vi.fn(),
  updateFriendFollowStatus: vi.fn(),
  getFriendByLineUserId: vi.fn(),
  getScenarios: vi.fn(),
  enrollFriendInScenario: vi.fn(),
  getScenarioSteps: vi.fn(),
  advanceFriendScenario: vi.fn(),
  completeFriendScenario: vi.fn(),
  upsertChatOnMessage: vi.fn(),
  getLineAccounts: vi.fn().mockResolvedValue([]),
  jstNow: vi.fn(),
  computeNextDeliveryAt: vi.fn(),
  resolveStepContent: vi.fn(),
  addTagToFriend: vi.fn(),
  getEntryRouteByRefCode: vi.fn(),
  getMessageTemplateById: vi.fn(),
  getFriendById: vi.fn(),
  getScenarioAccountId: vi.fn(),
  getLineAccountById: vi.fn(),
  hasFollowingLinkedFriend: vi.fn(),
  getTemplateById: vi.fn(),
  recordSignatureFailure: vi.fn().mockResolvedValue(undefined),
  recordSignatureSuccess: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@line-crm/line-sdk', async () => {
  const actual = await vi.importActual<typeof import('@line-crm/line-sdk')>('@line-crm/line-sdk');
  return {
    ...actual,
    verifySignature: vi.fn(),
    LineClient: vi.fn().mockImplementation(() => lineClientMocks),
  };
});

vi.mock('../services/event-bus.js', () => ({
  fireEvent: vi.fn().mockResolvedValue(undefined),
  logOutgoingMessage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../services/local-line-proxy.js', () => ({
  dispatchLineProxyLocally: vi.fn().mockResolvedValue(new Response(null, { status: 200 })),
}));

vi.mock('../services/step-delivery.js', () => ({
  buildMessage: vi.fn(),
  expandVariables: vi.fn(),
  resolveMetadata: vi.fn(),
  messageToLogPayload: vi.fn(),
}));

import { verifySignature } from '@line-crm/line-sdk';
import {
  addTagToFriend,
  advanceFriendScenario,
  completeFriendScenario,
  computeNextDeliveryAt,
  enrollFriendInScenario,
  getEntryRouteByRefCode,
  getFriendByLineUserId,
  getLineAccountById,
  getLineAccounts,
  getScenarioAccountId,
  hasFollowingLinkedFriend,
  getMessageTemplateById,
  getScenarioSteps,
  getScenarios,
  jstNow,
  recordSignatureFailure,
  recordSignatureSuccess,
  resolveStepContent,
  updateFriendFollowStatus,
  upsertChatOnMessage,
  upsertFriend,
} from '@line-crm/db';
import { fireEvent } from '../services/event-bus.js';
import { webhook } from './webhook.js';

function setupApp() {
  const app = new Hono();
  app.route('/', webhook);
  return app;
}

const baseEnv = {
  DB: {} as D1Database,
  LINE_CHANNEL_SECRET: 'env-default-secret',
  LINE_CHANNEL_ACCESS_TOKEN: 'env-default-token',
} as Record<string, unknown>;

const baseExecutionCtx = {
  waitUntil: vi.fn(),
  passThroughOnException: vi.fn(),
  props: {},
} as unknown as ExecutionContext;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getLineAccounts).mockResolvedValue([]);
});

describe('POST /webhook — DoS defenses (#104)', () => {
  test('rejects with 413 when Content-Length declares an oversized body', async () => {
    const app = setupApp();
    const res = await app.request(
      '/webhook',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(2 * 1024 * 1024), // 2 MiB > 1 MiB cap
          'X-Line-Signature': 'whatever',
        },
        body: JSON.stringify({ events: [] }),
      },
      baseEnv,
      baseExecutionCtx,
    );
    expect(res.status).toBe(413);
    // Signature verification must not even be attempted on an oversized body.
    expect(verifySignature).not.toHaveBeenCalled();
  });

  test('rejects with 413 when actual body exceeds the cap even if Content-Length is absent', async () => {
    const app = setupApp();
    const oversizedBody = 'x'.repeat(1024 * 1024 + 1);
    const res = await app.request(
      '/webhook',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Line-Signature': 'whatever',
        },
        body: oversizedBody,
      },
      baseEnv,
      baseExecutionCtx,
    );
    expect(res.status).toBe(413);
    expect(verifySignature).not.toHaveBeenCalled();
  });

  test('verifies signature before parsing JSON — malformed body with invalid signature never reaches the parser', async () => {
    vi.mocked(verifySignature).mockResolvedValue(false);

    const app = setupApp();
    // 44-char signature (valid HMAC-SHA256 base64 length) so it clears the
    // length pre-check and reaches verifySignature. Malformed JSON body: if
    // signature were verified *after* parse (old behavior), we'd hit the
    // parser-failure branch first. With signature-first, we get the invalid-
    // signature branch and never attempt to parse.
    const validShapedSignature = 'A'.repeat(43) + '=';
    const res = await app.request(
      '/webhook',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Line-Signature': validShapedSignature,
        },
        body: '{not valid json',
      },
      baseEnv,
      baseExecutionCtx,
    );
    expect(res.status).toBe(200);
    // verifySignature must run; rejection happens before any parse attempt.
    expect(verifySignature).toHaveBeenCalled();
    expect(verifySignature).toHaveBeenCalledWith('env-default-secret', '{not valid json', validShapedSignature);
  });

  test('rejects unsigned or malformed-signature requests without hitting verifySignature or D1', async () => {
    const app = setupApp();
    const res = await app.request(
      '/webhook',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // Missing X-Line-Signature header entirely.
        },
        body: JSON.stringify({ events: [] }),
      },
      baseEnv,
      baseExecutionCtx,
    );
    expect(res.status).toBe(200);
    // Fast-rejected before any crypto / DB work.
    expect(verifySignature).not.toHaveBeenCalled();
  });
});

describe('POST /webhook — signature failure recording (B-05)', () => {
  // The in-isolate throttle keys off Date.now(); earlier tests in this file
  // already recorded failures, so pin a clock that clears every window. Each
  // test gets its own minute slot so the per-isolate 10s throttle does not
  // leak between tests.
  let clockSpy: ReturnType<typeof vi.spyOn> | null = null;
  let clockSlotMs = Date.now();
  beforeEach(() => {
    clockSlotMs += 60_000;
    clockSpy = vi.spyOn(Date, 'now').mockReturnValue(clockSlotMs);
  });
  afterEach(() => {
    clockSpy?.mockRestore();
    clockSpy = null;
  });

  test('records an invalid signature against the single active account while still answering 200', async () => {
    vi.mocked(verifySignature).mockResolvedValue(false);
    vi.mocked(getLineAccounts).mockResolvedValue([
      { id: 'account-1', channel_secret: 'account-secret', is_active: 1 },
    ] as never);

    const app = setupApp();
    const body = JSON.stringify({ destination: 'bot', events: [{ type: 'follow' }] });
    const res = await app.request(
      '/webhook',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Line-Signature': 'A'.repeat(43) + '=',
        },
        body,
      },
      baseEnv,
      baseExecutionCtx,
    );

    // The 200 contract with LINE is unchanged — failures are recorded, not surfaced.
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    await vi.waitFor(() => {
      expect(recordSignatureFailure).toHaveBeenCalledTimes(1);
    });
    // Single active account → the failure is attributed to it.
    expect(recordSignatureFailure).toHaveBeenCalledWith(baseEnv.DB, 'account-1', 'unverified');
  });

  test('records an invalid signature as unattributed on multi-account installs', async () => {
    vi.mocked(verifySignature).mockResolvedValue(false);
    vi.mocked(getLineAccounts).mockResolvedValue([
      { id: 'account-1', channel_secret: 'secret-1', is_active: 1 },
      { id: 'account-2', channel_secret: 'secret-2', is_active: 1 },
    ] as never);

    const app = setupApp();
    const res = await app.request(
      '/webhook',
      {
        method: 'POST',
        headers: { 'X-Line-Signature': 'A'.repeat(43) + '=' },
        body: JSON.stringify({ events: [] }),
      },
      baseEnv,
      baseExecutionCtx,
    );

    expect(res.status).toBe(200);
    await vi.waitFor(() => {
      expect(recordSignatureFailure).toHaveBeenCalledWith(baseEnv.DB, null, 'unverified');
    });
  });

  test('records a missing signature in the background without touching verifySignature', async () => {
    const app = setupApp();
    const body = JSON.stringify({ destination: 'bot', events: [{ type: 'follow', source: { type: 'user', userId: 'U1' } }] });
    const res = await app.request(
      '/webhook',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      },
      baseEnv,
      baseExecutionCtx,
    );

    expect(res.status).toBe(200);
    expect(verifySignature).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(recordSignatureFailure).toHaveBeenCalledTimes(1);
    });
    expect(recordSignatureFailure).toHaveBeenCalledWith(baseEnv.DB, null, 'missing_signature');
  });

  test('throttles unverified-signature recording so 44-char junk cannot amplify D1 writes', async () => {
    vi.mocked(verifySignature).mockResolvedValue(false);
    vi.mocked(getLineAccounts).mockResolvedValue([
      { id: 'account-1', channel_secret: 'account-secret', is_active: 1 },
    ] as never);

    const app = setupApp();
    for (let i = 0; i < 5; i++) {
      const res = await app.request(
        '/webhook',
        {
          method: 'POST',
          headers: { 'X-Line-Signature': 'A'.repeat(43) + '=' },
          body: JSON.stringify({ events: [] }),
        },
        baseEnv,
        baseExecutionCtx,
      );
      expect(res.status).toBe(200);
    }

    // The first request records; the rest within the per-isolate window are
    // suppressed, so the recording read+write happens once, not per request.
    await vi.waitFor(() => {
      expect(recordSignatureFailure).toHaveBeenCalledTimes(1);
    });
  });

  test('never logs the request body when a signature fails', async () => {
    vi.mocked(verifySignature).mockResolvedValue(false);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const app = setupApp();
    const body = JSON.stringify({
      destination: 'bot',
      events: [{ type: 'message', message: { type: 'text', text: '機密本文' } }],
    });
    await app.request(
      '/webhook',
      {
        method: 'POST',
        headers: { 'X-Line-Signature': 'A'.repeat(43) + '=' },
        body,
      },
      baseEnv,
      baseExecutionCtx,
    );

    await vi.waitFor(() => {
      expect(recordSignatureFailure).toHaveBeenCalled();
    });
    for (const call of errorSpy.mock.calls) {
      expect(String(call.join(' '))).not.toContain('機密本文');
    }
    errorSpy.mockRestore();
  });

  test('records the last verified receive time on the success path', async () => {
    vi.mocked(verifySignature).mockResolvedValue(true);
    vi.mocked(getLineAccounts).mockResolvedValue([
      { id: 'account-ok', channel_secret: 's', channel_access_token: 't', is_active: 1 },
    ] as never);

    const app = setupApp();
    await app.request(
      '/webhook',
      {
        method: 'POST',
        headers: { 'X-Line-Signature': 'A'.repeat(43) + '=' },
        body: JSON.stringify({ events: [] }),
      },
      baseEnv,
      baseExecutionCtx,
    );

    expect(recordSignatureSuccess).toHaveBeenCalledWith(baseEnv.DB, 'account-ok');
    expect(recordSignatureFailure).not.toHaveBeenCalled();
  });
});

describe('POST /webhook — postback events', () => {
  test('fires postback_received with postback.data so IF-THEN automations run on rich menu taps', async () => {
    vi.mocked(verifySignature).mockResolvedValue(true);
    vi.mocked(jstNow).mockReturnValue('2026-07-19T12:00:00.000+09:00');
    vi.mocked(getFriendByLineUserId).mockResolvedValue({
      id: 'friend-1',
      line_user_id: 'U-existing',
      display_name: 'Existing Friend',
      picture_url: null,
      status_message: null,
      is_following: 1,
      user_id: null,
      line_account_id: null,
      metadata: '{}',
      first_tracked_link_id: null,
      created_at: '2026-07-19T12:00:00.000+09:00',
      updated_at: '2026-07-19T12:00:00.000+09:00',
    });

    const stmt = {
      bind: vi.fn(),
      run: vi.fn().mockResolvedValue({}),
      all: vi.fn().mockResolvedValue({ results: [] }), // no auto_reply match
    };
    stmt.bind.mockReturnValue(stmt);
    const db = { prepare: vi.fn().mockReturnValue(stmt) } as unknown as D1Database;

    const executionCtx = {
      waitUntil: vi.fn(),
      passThroughOnException: vi.fn(),
      props: {},
    } as unknown as ExecutionContext;

    const app = setupApp();
    const validShapedSignature = 'A'.repeat(43) + '=';
    const res = await app.request(
      '/webhook',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Line-Signature': validShapedSignature,
        },
        body: JSON.stringify({
          destination: 'bot',
          events: [
            {
              type: 'postback',
              replyToken: 'reply-token-postback',
              postback: { data: 'tag:premium' },
              timestamp: Date.now(),
              source: { type: 'user', userId: 'U-existing' },
              webhookEventId: 'event-postback-1',
              deliveryContext: { isRedelivery: false },
              mode: 'active',
            },
          ],
        }),
      },
      { ...baseEnv, DB: db },
      executionCtx,
    );

    expect(res.status).toBe(200);
    const processing = vi.mocked(executionCtx.waitUntil).mock.calls[0]?.[0] as Promise<unknown>;
    await processing;

    // No auto-reply matched — the reply token must be handed to the event bus
    // so automations can still use it for free reply delivery.
    expect(fireEvent).toHaveBeenCalledWith(
      db,
      'postback_received',
      {
        friendId: 'friend-1',
        eventData: { text: 'tag:premium', matched: false },
        replyToken: 'reply-token-postback',
      },
      'env-default-token',
      null,
    );
    expect(lineClientMocks.replyMessage).not.toHaveBeenCalled();
  });

  test('silent auto-reply rule suppresses the reply but still fires postback_received as matched', async () => {
    vi.mocked(verifySignature).mockResolvedValue(true);
    vi.mocked(jstNow).mockReturnValue('2026-07-19T12:00:00.000+09:00');
    vi.mocked(getFriendByLineUserId).mockResolvedValue({
      id: 'friend-1',
      line_user_id: 'U-existing',
      display_name: 'Existing Friend',
      picture_url: null,
      status_message: null,
      is_following: 1,
      user_id: null,
      line_account_id: null,
      metadata: '{}',
      first_tracked_link_id: null,
      created_at: '2026-07-19T12:00:00.000+09:00',
      updated_at: '2026-07-19T12:00:00.000+09:00',
    });

    const stmt = {
      bind: vi.fn(),
      run: vi.fn().mockResolvedValue({}),
      all: vi.fn().mockResolvedValue({
        results: [
          {
            id: 'rule-1',
            keyword: 'tag:premium',
            match_type: 'exact',
            response_type: 'silent',
            response_content: '',
            template_id: null,
          },
        ],
      }),
    };
    stmt.bind.mockReturnValue(stmt);
    const db = { prepare: vi.fn().mockReturnValue(stmt) } as unknown as D1Database;

    const executionCtx = {
      waitUntil: vi.fn(),
      passThroughOnException: vi.fn(),
      props: {},
    } as unknown as ExecutionContext;

    const app = setupApp();
    const validShapedSignature = 'A'.repeat(43) + '=';
    const res = await app.request(
      '/webhook',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Line-Signature': validShapedSignature,
        },
        body: JSON.stringify({
          destination: 'bot',
          events: [
            {
              type: 'postback',
              replyToken: 'reply-token-postback',
              postback: { data: 'tag:premium' },
              timestamp: Date.now(),
              source: { type: 'user', userId: 'U-existing' },
              webhookEventId: 'event-postback-2',
              deliveryContext: { isRedelivery: false },
              mode: 'active',
            },
          ],
        }),
      },
      { ...baseEnv, DB: db },
      executionCtx,
    );

    expect(res.status).toBe(200);
    const processing = vi.mocked(executionCtx.waitUntil).mock.calls[0]?.[0] as Promise<unknown>;
    await processing;

    // Silent rule: no reply sent, but matched=true and the unconsumed reply
    // token still reaches the event bus (rich menu tap → silent + add_tag flow).
    expect(lineClientMocks.replyMessage).not.toHaveBeenCalled();
    expect(fireEvent).toHaveBeenCalledWith(
      db,
      'postback_received',
      {
        friendId: 'friend-1',
        eventData: { text: 'tag:premium', matched: true },
        replyToken: 'reply-token-postback',
      },
      'env-default-token',
      null,
    );
  });
});

describe('POST /webhook — first-contact existing friends', () => {
  test('auto-registers an unknown text-message sender without firing friend_add handling', async () => {
    vi.mocked(verifySignature).mockResolvedValue(true);
    vi.mocked(getFriendByLineUserId).mockResolvedValue(null);
    vi.mocked(jstNow).mockReturnValue('2026-06-18T12:00:00.000+09:00');
    lineClientMocks.getProfile.mockResolvedValue({
      userId: 'U-existing',
      displayName: 'Existing Friend',
      pictureUrl: 'https://example.com/profile.jpg',
      statusMessage: 'hello',
    });
    vi.mocked(upsertFriend).mockResolvedValue({
      id: 'friend-1',
      line_user_id: 'U-existing',
      display_name: 'Existing Friend',
      picture_url: 'https://example.com/profile.jpg',
      status_message: 'hello',
      is_following: 1,
      user_id: null,
      line_account_id: null,
      metadata: '{}',
      first_tracked_link_id: null,
      created_at: '2026-06-18T12:00:00.000+09:00',
      updated_at: '2026-06-18T12:00:00.000+09:00',
    });
    vi.mocked(upsertChatOnMessage).mockResolvedValue({
      id: 'chat-1',
      friend_id: 'friend-1',
      operator_id: null,
      status: 'unread',
      notes: null,
      last_message_at: '2026-06-18T12:00:00.000+09:00',
      created_at: '2026-06-18T12:00:00.000+09:00',
      updated_at: '2026-06-18T12:00:00.000+09:00',
    });

    const stmt = {
      bind: vi.fn(),
      run: vi.fn().mockResolvedValue({}),
      all: vi.fn().mockResolvedValue({ results: [] }),
    };
    stmt.bind.mockReturnValue(stmt);
    const db = { prepare: vi.fn().mockReturnValue(stmt) } as unknown as D1Database;

    const executionCtx = {
      waitUntil: vi.fn(),
      passThroughOnException: vi.fn(),
      props: {},
    } as unknown as ExecutionContext;

    const app = setupApp();
    const validShapedSignature = 'A'.repeat(43) + '=';
    const res = await app.request(
      '/webhook',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Line-Signature': validShapedSignature,
        },
        body: JSON.stringify({
          destination: 'bot',
          events: [
            {
              type: 'message',
              replyToken: 'reply-token',
              message: { type: 'text', id: 'message-1', text: 'こんにちは' },
              timestamp: Date.now(),
              source: { type: 'user', userId: 'U-existing' },
              webhookEventId: 'event-1',
              deliveryContext: { isRedelivery: false },
              mode: 'active',
            },
          ],
        }),
      },
      { ...baseEnv, DB: db },
      executionCtx,
    );

    expect(res.status).toBe(200);
    const processing = vi.mocked(executionCtx.waitUntil).mock.calls[0]?.[0] as Promise<unknown>;
    await processing;

    expect(lineClientMocks.getProfile).toHaveBeenCalledWith('U-existing');
    expect(upsertFriend).toHaveBeenCalledWith(db, {
      lineUserId: 'U-existing',
      displayName: 'Existing Friend',
      pictureUrl: 'https://example.com/profile.jpg',
      statusMessage: 'hello',
      lineAccountId: null,
      accountMode: 'rebind',
    });
    expect(upsertChatOnMessage).toHaveBeenCalledWith(db, 'friend-1');
    expect(fireEvent).toHaveBeenCalledWith(
      db,
      'message_received',
      expect.objectContaining({ friendId: 'friend-1' }),
      'env-default-token',
      null,
    );
    expect(getScenarios).not.toHaveBeenCalled();
    expect(enrollFriendInScenario).not.toHaveBeenCalled();

    // Keep the unrelated DB stubs quiet but type-checked as mocked imports.
    expect(updateFriendFollowStatus).not.toHaveBeenCalled();
    expect(getScenarioSteps).not.toHaveBeenCalled();
    expect(advanceFriendScenario).not.toHaveBeenCalled();
    expect(completeFriendScenario).not.toHaveBeenCalled();
    expect(computeNextDeliveryAt).not.toHaveBeenCalled();
    expect(resolveStepContent).not.toHaveBeenCalled();
    expect(addTagToFriend).not.toHaveBeenCalled();
    expect(getEntryRouteByRefCode).not.toHaveBeenCalled();
    expect(getMessageTemplateById).not.toHaveBeenCalled();
  });
});

describe('POST /webhook — referral route owned by another account', () => {
  test.each([
    ['enrolls its scenario only', true, 1, true],
    ['drops it entirely', false, 0, true],
    ['drops it on a webhook matching no account row', false, 0, false],
  ])('follow with linked identity: %s (%s)', async (_label, linked, enrollCalls, registered) => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(verifySignature).mockResolvedValue(true);
    vi.mocked(getLineAccounts).mockResolvedValue((registered
      ? [{ id: 'acct-b', is_active: 1, channel_secret: 'env-default-secret', channel_access_token: 'tok-b' }]
      : []) as never);
    vi.mocked(getLineAccountById).mockResolvedValue(
      { id: 'acct-a', channel_access_token: 'tok-a' } as never,
    );
    lineClientMocks.getProfile.mockResolvedValue({ displayName: 'Tester' });
    vi.mocked(upsertFriend).mockResolvedValue({
      id: 'f-1', ref_code: 'stale-ref', line_user_id: 'U1', created_at: '2026-01-01',
    } as never);
    vi.mocked(getEntryRouteByRefCode).mockResolvedValue({
      id: 'er-1', scenario_id: 'scn-a', intro_template_id: 'tpl-a',
      run_account_friend_add_scenarios: 0,
    } as never);
    vi.mocked(getScenarioAccountId).mockResolvedValue('acct-a');
    vi.mocked(hasFollowingLinkedFriend).mockResolvedValue(linked);
    vi.mocked(getScenarios).mockResolvedValue([]);
    vi.mocked(enrollFriendInScenario).mockResolvedValue({ id: 'fs-1' } as never);
    const stmt = {
      bind: () => stmt,
      run: async () => ({ meta: { changes: 0 } }),
      first: async () => null,
      all: async () => ({ results: [] }),
    };
    const waits: Promise<unknown>[] = [];

    await setupApp().request(
      '/webhook',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Line-Signature': 'A'.repeat(43) + '=' },
        body: JSON.stringify({
          destination: 'bot',
          events: [{
            type: 'follow', replyToken: 'rt', timestamp: Date.now(),
            source: { type: 'user', userId: 'U1' },
          }],
        }),
      },
      { ...baseEnv, DB: { prepare: () => stmt } },
      { ...baseExecutionCtx, waitUntil: (p: Promise<unknown>) => { waits.push(p); } } as ExecutionContext,
    );
    await Promise.all(waits);

    // The foreign override must not suppress this account's welcome loop.
    expect(getScenarios).toHaveBeenCalled();
    expect(getMessageTemplateById).not.toHaveBeenCalled();
    expect(lineClientMocks.pushMessage).not.toHaveBeenCalled();
    expect(enrollFriendInScenario).toHaveBeenCalledTimes(enrollCalls);
    errorSpy.mockRestore();
  });
});
