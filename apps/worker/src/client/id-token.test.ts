import { describe, expect, test } from 'vitest';
import {
  EXPIRED_SESSION_MESSAGE,
  FORM_DRAFT_TTL_MS,
  claimTokenRefreshAttempt,
  describeSubmitFailure,
  isIdTokenStale,
  saveFormDraft,
  takeFormDraft,
  type KeyValueStorage,
} from './id-token.js';

function b64url(value: string): string {
  return Buffer.from(value).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function idTokenWithExp(expSeconds: number): string {
  return `${b64url('{"alg":"HS256"}')}.${b64url(JSON.stringify({ sub: 'U0', exp: expSeconds }))}.sig`;
}

function memoryStorage(): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => (data.has(k) ? data.get(k)! : null),
    setItem: (k, v) => { data.set(k, v); },
    removeItem: (k) => { data.delete(k); },
  };
}

const LAUNCH = Date.UTC(2027, 0, 2, 0, 0, 0);
const HOUR = 3_600_000;

describe('isIdTokenStale', () => {
  // Reproduces #547: the token issued at launch (exp = launch + 1h) is still
  // what the SDK returns when the user submits after the page sat open.
  const launchToken = idTokenWithExp((LAUNCH + HOUR) / 1000);

  test('right after launch the token is usable', () => {
    expect(isIdTokenStale(launchToken, LAUNCH + 5 * 60_000)).toBe(false);
  });

  test('a form left open for over an hour holds an expired token', () => {
    expect(isIdTokenStale(launchToken, LAUNCH + HOUR + 60_000)).toBe(true);
  });

  test('a token expiring within 60s counts as stale', () => {
    expect(isIdTokenStale(launchToken, LAUNCH + HOUR - 30_000)).toBe(true);
  });

  test('missing or malformed tokens are stale', () => {
    expect(isIdTokenStale(null, LAUNCH)).toBe(true);
    expect(isIdTokenStale('not-a-jwt', LAUNCH)).toBe(true);
    expect(isIdTokenStale(`${b64url('{}')}.${b64url('{"sub":"U0"}')}.sig`, LAUNCH)).toBe(true);
  });
});

describe('claimTokenRefreshAttempt', () => {
  test('allows one re-open per minute so a still-stale token cannot loop', () => {
    const storage = memoryStorage();
    expect(claimTokenRefreshAttempt(storage, LAUNCH)).toBe(true);
    expect(claimTokenRefreshAttempt(storage, LAUNCH + 30_000)).toBe(false);
    expect(claimTokenRefreshAttempt(storage, LAUNCH + 61_000)).toBe(true);
  });

  test('without storage a single attempt is still allowed', () => {
    expect(claimTokenRefreshAttempt(null, LAUNCH)).toBe(true);
  });
});

describe('form draft', () => {
  const answers = { name: '山田', plan: 'B', topics: ['a', 'c'] };

  test('answers saved before re-opening are restored once', () => {
    const storage = memoryStorage();
    expect(saveFormDraft(storage, 'form-1', 'U1', answers, LAUNCH)).toBe(true);
    expect(takeFormDraft(storage, 'form-2', 'U1', LAUNCH + 1000)).toBeNull();
    expect(takeFormDraft(storage, 'form-1', 'U1', LAUNCH + 1000)).toEqual(answers);
    expect(takeFormDraft(storage, 'form-1', 'U1', LAUNCH + 2000)).toBeNull();
    expect(storage.data.size).toBe(0);
  });

  test('old drafts are dropped instead of restored', () => {
    const storage = memoryStorage();
    saveFormDraft(storage, 'form-1', 'U1', answers, LAUNCH);
    expect(takeFormDraft(storage, 'form-1', 'U1', LAUNCH + FORM_DRAFT_TTL_MS + 1)).toBeNull();
    expect(storage.data.size).toBe(0);
  });

  test('a draft is never restored for a different LINE user', () => {
    const storage = memoryStorage();
    saveFormDraft(storage, 'form-1', 'U1', answers, LAUNCH);
    expect(takeFormDraft(storage, 'form-1', 'U2', LAUNCH + 1000)).toBeNull();
    expect(storage.data.size).toBe(0);
  });

  test('corrupt drafts and unavailable storage are ignored', () => {
    const storage = memoryStorage();
    storage.setItem('lh_form_draft:form-1', '{broken');
    expect(takeFormDraft(storage, 'form-1', 'U1', LAUNCH)).toBeNull();
    expect(saveFormDraft(null, 'form-1', 'U1', answers, LAUNCH)).toBe(false);
    expect(takeFormDraft(null, 'form-1', 'U1', LAUNCH)).toBeNull();
    const throwing: KeyValueStorage = {
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('denied'); },
      removeItem: () => { throw new Error('denied'); },
    };
    expect(saveFormDraft(throwing, 'form-1', 'U1', answers, LAUNCH)).toBe(false);
    expect(takeFormDraft(throwing, 'form-1', 'U1', LAUNCH)).toBeNull();
  });
});

describe('describeSubmitFailure', () => {
  test('401 is explained instead of showing "401: Unauthorized"', () => {
    expect(describeSubmitFailure(401, 'Unauthorized')).toBe(EXPIRED_SESSION_MESSAGE);
  });

  test('other failures keep status and server message', () => {
    expect(describeSubmitFailure(404, 'Friend not found')).toBe('404: Friend not found');
  });
});
