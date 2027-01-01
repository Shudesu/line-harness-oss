/**
 * LIFF ID token helpers shared by the LIFF entry (main.ts) and the form page.
 *
 * LINE ID tokens expire 1h after issue. The LIFF SDK keeps returning the
 * token it got at init, so a page that stays open (e.g. a form left in the
 * background of the LINE app) ends up sending an expired token and every
 * verify-backed API answers 401.
 */

/** Minimal Storage subset so the helpers can be unit-tested without a DOM. */
export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** True when the token is missing, unreadable, or expires within 60s. */
export function isIdTokenStale(idToken: string | null, now: number = Date.now()): boolean {
  if (!idToken) return true;
  try {
    const payloadB64 = idToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(payloadB64)) as { exp?: number };
    // 60s margin so a token about to expire mid-flow also counts as stale
    return typeof payload.exp !== 'number' || payload.exp * 1000 < now + 60_000;
  } catch {
    return true;
  }
}

const TOKEN_REFRESH_GUARD_KEY = 'lh_token_refresh_at';

/**
 * Loop guard for re-opening the page to get a fresh token. Returns true (and
 * records the attempt) unless an attempt was already made within the last
 * minute — then the token is still stale after a round-trip (clock skew,
 * login cancelled) and the caller should not redirect again.
 */
export function claimTokenRefreshAttempt(storage: KeyValueStorage | null, now: number = Date.now()): boolean {
  if (!storage) return true;
  let last = 0;
  try {
    last = Number(storage.getItem(TOKEN_REFRESH_GUARD_KEY) || 0);
  } catch { /* storage unavailable — still allow a single attempt */ }
  if (now - last < 60_000) return false;
  try {
    storage.setItem(TOKEN_REFRESH_GUARD_KEY, String(now));
  } catch { /* ignore */ }
  return true;
}

// ─── Form draft (kept across the re-open) ───────────────────────────
// Stored in localStorage: in Tall/Compact LIFF views a LIFF-to-LIFF transition
// closes and re-opens the in-app browser, which would drop sessionStorage.
// Drafts are bound to the LINE user, expire quickly and are removed on read.

const FORM_DRAFT_PREFIX = 'lh_form_draft:';
/** Drafts older than this are discarded instead of restored. */
export const FORM_DRAFT_TTL_MS = 30 * 60_000;

export function saveFormDraft(
  storage: KeyValueStorage | null,
  formId: string,
  owner: string,
  data: Record<string, unknown>,
  now: number = Date.now(),
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(FORM_DRAFT_PREFIX + formId, JSON.stringify({ savedAt: now, owner, data }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns the saved draft for the form (once) and removes it from storage.
 * Drafts saved by another LINE user or older than FORM_DRAFT_TTL_MS are
 * discarded.
 */
export function takeFormDraft(
  storage: KeyValueStorage | null,
  formId: string,
  owner: string,
  now: number = Date.now(),
): Record<string, unknown> | null {
  if (!storage) return null;
  let raw: string | null = null;
  try {
    raw = storage.getItem(FORM_DRAFT_PREFIX + formId);
    if (raw !== null) storage.removeItem(FORM_DRAFT_PREFIX + formId);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { savedAt?: unknown; owner?: unknown; data?: unknown };
    if (typeof parsed.savedAt !== 'number' || now - parsed.savedAt > FORM_DRAFT_TTL_MS) return null;
    if (parsed.owner !== owner) return null;
    if (!parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) return null;
    return parsed.data as Record<string, unknown>;
  } catch {
    return null;
  }
}

// ─── Error text ─────────────────────────────────────────────────────

export const EXPIRED_SESSION_MESSAGE =
  '開いてから時間がたったため送信できませんでした。いったん閉じて、もう一度開いてからお送りください。';

/**
 * Message shown when a submit request fails. A 401 from the form API means the
 * LINE ID token was rejected (in practice: expired), which "401: Unauthorized"
 * does not explain to the end user.
 */
export function describeSubmitFailure(status: number, serverMessage: string): string {
  if (status === 401) return EXPIRED_SESSION_MESSAGE;
  return `${status}: ${serverMessage}`;
}
