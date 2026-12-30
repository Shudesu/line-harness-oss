/**
 * account_settings table helpers.
 *
 * The table stores arbitrary key/value pairs keyed by (line_account_id, key).
 * Each setting is a JSON-encoded string so the column type never changes.
 */

/**
 * Retrieve a raw setting value (JSON string) for an account.
 * Returns null when the key is not set.
 */
export async function getAccountSetting(
  db: D1Database,
  accountId: string,
  key: string,
): Promise<string | null> {
  const row = await db
    .prepare(`SELECT value FROM account_settings WHERE line_account_id = ? AND key = ?`)
    .bind(accountId, key)
    .first<{ value: string }>();
  return row?.value ?? null;
}

/**
 * Upsert a raw setting value (JSON string) for an account.
 */
export async function setAccountSetting(
  db: D1Database,
  accountId: string,
  key: string,
  value: string,
): Promise<void> {
  const id = crypto.randomUUID();
  const now = new Date(Date.now() + 9 * 60 * 60_000)
    .toISOString()
    .replace('Z', '+09:00');

  await db
    .prepare(
      `INSERT INTO account_settings (id, line_account_id, key, value, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (line_account_id, key) DO UPDATE SET value = ?, updated_at = ?`,
    )
    .bind(id, accountId, key, value, now, now, value, now)
    .run();
}

// ── URL settings (link_base_url / tracked_link_base_url) ─────────────────────

const LINK_BASE_URL_KEY = 'link_base_url';
const TRACKED_LINK_BASE_URL_KEY = 'tracked_link_base_url';

async function getUrlSetting(
  db: D1Database,
  accountId: string,
  key: string,
): Promise<string | null> {
  const raw = await getAccountSetting(db, accountId, key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as string;
  } catch {
    return null;
  }
}

/**
 * Validate and persist an https URL setting.
 *
 * Rules:
 *  - Empty string clears the setting (returns without storing).
 *  - Must start with "https://".
 *  - Trailing slash is stripped before saving.
 *
 * Throws a descriptive Error on validation failure.
 */
async function setUrlSetting(
  db: D1Database,
  accountId: string,
  key: string,
  value: string,
): Promise<void> {
  const trimmed = value.trim();

  if (trimmed === '') {
    // Clear the setting.
    await db
      .prepare(
        `DELETE FROM account_settings WHERE line_account_id = ? AND key = ?`,
      )
      .bind(accountId, key)
      .run();
    return;
  }

  if (!trimmed.startsWith('https://')) {
    throw new Error(`${key} must start with https://`);
  }

  const normalized = trimmed.replace(/\/$/, '');
  await setAccountSetting(db, accountId, key, JSON.stringify(normalized));
}

/**
 * Get the configured short-link base URL for an account (affiliate links).
 * Returns null when not set (caller should fall back to WORKER_URL/r).
 * The stored value has no trailing slash.
 */
export async function getLinkBaseUrl(
  db: D1Database,
  accountId: string,
): Promise<string | null> {
  return getUrlSetting(db, accountId, LINK_BASE_URL_KEY);
}

export async function setLinkBaseUrl(
  db: D1Database,
  accountId: string,
  value: string,
): Promise<void> {
  return setUrlSetting(db, accountId, LINK_BASE_URL_KEY, value);
}

/**
 * Get the configured base URL for message tracked links (/t/...).
 * When set, auto-tracked message URLs are built as `${base}/t/<code>` instead
 * of `${WORKER_URL}/t/<code>`. The domain must route /t/* to the Worker
 * (Redirect Rule or Custom Domain). Returns null when not set.
 *
 * Kept separate from link_base_url on purpose: existing deployments map that
 * domain's root paths to /r/ (affiliate), so silently reusing it for /t/
 * would emit broken URLs on upgrade.
 */
export async function getTrackedLinkBaseUrl(
  db: D1Database,
  accountId: string,
): Promise<string | null> {
  return getUrlSetting(db, accountId, TRACKED_LINK_BASE_URL_KEY);
}

export async function setTrackedLinkBaseUrl(
  db: D1Database,
  accountId: string,
  value: string,
): Promise<void> {
  return setUrlSetting(db, accountId, TRACKED_LINK_BASE_URL_KEY, value);
}

// ── Chat friend-info panel (chat_friend_info) ────────────────────────────────

const CHAT_FRIEND_INFO_KEY = 'chat_friend_info';

/** Upper bounds that keep the stored JSON small and the panel readable. */
export const CHAT_FRIEND_INFO_LIMITS = {
  metadataFields: 50,
  metadataKeyLength: 100,
  metadataLabelLength: 50,
  tagIds: 500,
  tagIdLength: 100,
} as const;

export type ChatFriendInfoMode = 'all' | 'selected';

export interface ChatFriendInfoMetadataField {
  /** Top-level key of friends.metadata. */
  key: string;
  /** Label shown instead of the key. Empty string shows the key itself. */
  label: string;
}

/**
 * Which friend metadata and tags the 友だち詳細 panel of the chat screen shows.
 *
 * Presentation only: hidden values stay readable through the friends API and
 * the friends screen. The default ('all' for both) matches the panel's
 * behaviour before this setting existed.
 */
export interface ChatFriendInfoSettings {
  metadataMode: ChatFriendInfoMode;
  /** Keys to show, in display order. Used when metadataMode is 'selected'. */
  metadataFields: ChatFriendInfoMetadataField[];
  /** In 'selected' mode, also list chosen keys the friend has no value for. */
  showEmptyMetadata: boolean;
  tagMode: ChatFriendInfoMode;
  /** Tags to show. Used when tagMode is 'selected'. */
  tagIds: string[];
}

export function defaultChatFriendInfoSettings(): ChatFriendInfoSettings {
  return {
    metadataMode: 'all',
    metadataFields: [],
    showEmptyMetadata: false,
    tagMode: 'all',
    tagIds: [],
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseMode(value: unknown, name: string): ChatFriendInfoMode {
  if (value === undefined) return 'all';
  if (value === 'all' || value === 'selected') return value;
  throw new Error(`${name} must be 'all' or 'selected'`);
}

/**
 * Validate and normalise chat friend-info settings.
 *
 * Omitted fields fall back to the defaults, so values saved before a field was
 * added keep working. Keys and labels are trimmed; tag IDs are de-duplicated.
 * Throws a descriptive Error when the input has the wrong shape.
 */
export function normalizeChatFriendInfoSettings(input: unknown): ChatFriendInfoSettings {
  if (!isPlainObject(input)) throw new Error('settings must be an object');

  const metadataMode = parseMode(input.metadataMode, 'metadataMode');
  const tagMode = parseMode(input.tagMode, 'tagMode');

  const showEmptyMetadata = input.showEmptyMetadata ?? false;
  if (typeof showEmptyMetadata !== 'boolean') {
    throw new Error('showEmptyMetadata must be a boolean');
  }

  const rawFields = input.metadataFields ?? [];
  if (!Array.isArray(rawFields)) throw new Error('metadataFields must be an array');
  if (rawFields.length > CHAT_FRIEND_INFO_LIMITS.metadataFields) {
    throw new Error(`metadataFields accepts at most ${CHAT_FRIEND_INFO_LIMITS.metadataFields} entries`);
  }
  const seenKeys = new Set<string>();
  const metadataFields = rawFields.map((field): ChatFriendInfoMetadataField => {
    if (!isPlainObject(field) || typeof field.key !== 'string') {
      throw new Error('each metadataFields entry needs a string key');
    }
    const key = field.key.trim();
    if (!key) throw new Error('metadata keys must not be empty');
    if (key.length > CHAT_FRIEND_INFO_LIMITS.metadataKeyLength) {
      throw new Error(`metadata keys must be at most ${CHAT_FRIEND_INFO_LIMITS.metadataKeyLength} characters`);
    }
    if (seenKeys.has(key)) throw new Error(`metadata key "${key}" is listed more than once`);
    seenKeys.add(key);

    const rawLabel = field.label ?? '';
    if (typeof rawLabel !== 'string') throw new Error('metadata labels must be strings');
    const label = rawLabel.trim();
    if (label.length > CHAT_FRIEND_INFO_LIMITS.metadataLabelLength) {
      throw new Error(`metadata labels must be at most ${CHAT_FRIEND_INFO_LIMITS.metadataLabelLength} characters`);
    }
    return { key, label };
  });

  const rawTagIds = input.tagIds ?? [];
  if (!Array.isArray(rawTagIds)) throw new Error('tagIds must be an array');
  if (rawTagIds.some((id) => typeof id !== 'string' || id === '' || id.length > CHAT_FRIEND_INFO_LIMITS.tagIdLength)) {
    throw new Error(`tagIds must contain non-empty strings of at most ${CHAT_FRIEND_INFO_LIMITS.tagIdLength} characters`);
  }
  const tagIds = [...new Set(rawTagIds as string[])];
  if (tagIds.length > CHAT_FRIEND_INFO_LIMITS.tagIds) {
    throw new Error(`tagIds accepts at most ${CHAT_FRIEND_INFO_LIMITS.tagIds} entries`);
  }

  return { metadataMode, metadataFields, showEmptyMetadata, tagMode, tagIds };
}

/**
 * Get the chat friend-info settings. Returns the defaults when nothing is
 * stored or the stored value can no longer be read, so the panel always
 * falls back to showing everything.
 */
export async function getChatFriendInfoSettings(
  db: D1Database,
  accountId: string,
): Promise<ChatFriendInfoSettings> {
  const raw = await getAccountSetting(db, accountId, CHAT_FRIEND_INFO_KEY);
  if (!raw) return defaultChatFriendInfoSettings();
  try {
    return normalizeChatFriendInfoSettings(JSON.parse(raw));
  } catch {
    return defaultChatFriendInfoSettings();
  }
}

/** Persist settings already validated with normalizeChatFriendInfoSettings. */
export async function setChatFriendInfoSettings(
  db: D1Database,
  accountId: string,
  settings: ChatFriendInfoSettings,
): Promise<void> {
  await setAccountSetting(db, accountId, CHAT_FRIEND_INFO_KEY, JSON.stringify(settings));
}
