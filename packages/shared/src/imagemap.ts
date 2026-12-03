/** LINE imagemap ("rich message") payloads are stored in `image` content to avoid a
 * schema change. They are identified by shape: an image message carries
 * originalContentUrl / previewImageUrl, an imagemap carries baseUrl / baseSize.
 */
export type ImagemapContent = {
  baseUrl: string;
  baseSize: { width: number; height: number };
  altText?: unknown;
  actions?: unknown;
};

/** Regular image URLs win: such a payload is always sent and validated as an image. */
export function hasImageMessageUrls(value: object): boolean {
  return 'originalContentUrl' in value || 'previewImageUrl' in value;
}

export function isImagemapContent(value: unknown): value is ImagemapContent {
  if (!value || typeof value !== 'object' || hasImageMessageUrls(value)) return false;
  const { baseUrl, baseSize } = value as { baseUrl?: unknown; baseSize?: unknown };
  if (typeof baseUrl !== 'string' || !baseUrl || !baseSize || typeof baseSize !== 'object') return false;
  const { width, height } = baseSize as { width?: unknown; height?: unknown };
  return typeof width === 'number' && typeof height === 'number';
}

/** Thumbnail URL for a stored `image` payload of either shape (admin UI). */
export function imagePreviewUrl(value: unknown): string | undefined {
  if (isImagemapContent(value)) return `${value.baseUrl}/460`;
  const image = value as { previewImageUrl?: string; originalContentUrl?: string } | null;
  return image?.previewImageUrl || image?.originalContentUrl;
}

const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max;

const isInteger = (value: unknown, min: number): boolean =>
  Number.isInteger(value) && (value as number) >= min;

/** RFC 3986 characters and complete percent escapes only. */
const ENCODED_URL = /^(?:[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=-]|%[0-9A-Fa-f]{2})+$/;

/** LINE expects UTF-8 percent-encoded URLs and the stored string is sent as is,
 * so anything `new URL()` would silently accept or encode is refused.
 */
function parseUrl(value: string): URL | null {
  if (!ENCODED_URL.test(value)) return null;
  try { return new URL(value); } catch { return null; }
}

/** Longer than any real LIFF ID, so limits checked at save time still hold after sending. */
const LIFF_ID_STAND_IN = 'x'.repeat(32);

function isLinkUri(value: unknown): boolean {
  if (!isText(value, 1000)) return false;
  if (/^https?:\/\/[^/?#]/.test(value) || /^(line|tel):./.test(value)) return parseUrl(value) !== null;
  return false;
}

function isImagemapAction(value: unknown, size: { width: number; height: number }): boolean {
  if (!value || typeof value !== 'object') return false;
  const action = value as Record<string, unknown>;
  const area = action.area as Record<string, unknown> | null | undefined;
  if (!area || !isInteger(area.x, 0) || !isInteger(area.y, 0)
      || !isInteger(area.width, 1) || !isInteger(area.height, 1)
      || (area.x as number) + (area.width as number) > size.width
      || (area.y as number) + (area.height as number) > size.height) return false;
  if (action.label !== undefined && (typeof action.label !== 'string' || action.label.length > 100)) return false;
  if (action.type === 'uri') return isLinkUri(action.linkUri);
  if (action.type === 'message') return isText(action.text, 400);
  if (action.type === 'clipboard') return isText(action.clipboardText, 1000);
  return false;
}

/** Save-time checks, so a draft LINE would reject fails before it is scheduled. */
export function validateImagemapContent(value: Record<string, unknown>, broadcastAltText?: unknown): string | null {
  // The broadcast's altText is sent as is, without variable expansion.
  if (typeof broadcastAltText === 'string' && /\{\{\s*(name|liff_id)\s*\}\}/.test(broadcastAltText)) {
    return 'imagemapの配信のaltTextには差し込み変数を使えません';
  }
  const expanded = JSON.parse(
    JSON.stringify(value).replace(/\{\{\s*liff_id\s*\}\}/g, LIFF_ID_STAND_IN),
  ) as Record<string, unknown>;
  const { baseUrl, baseSize, altText, actions } = expanded;
  // The admin UI and some delivery logs show the stored baseUrl, so it must be literal.
  if (typeof value.baseUrl === 'string' && value.baseUrl.includes('{{')) {
    return 'imagemapのbaseUrlには差し込み変数を使えません';
  }
  if (!isText(baseUrl, 2000) || !/^https:\/\/[^/?#]+(?:\/[^?#]*)?$/.test(baseUrl) || !parseUrl(baseUrl)) {
    return 'imagemapのbaseUrlにはクエリを含まないHTTPSのURLが必要です（日本語などはパーセントエンコードしてください）';
  }
  const size = baseSize as { width?: unknown; height?: unknown } | null | undefined;
  if (size?.width !== 1040 || !isInteger(size.height, 1)) {
    return 'imagemapのbaseSizeはwidthを1040、heightを正の整数で指定してください';
  }
  // Per-recipient values could push a field over LINE's limits mid-delivery, so
  // imagemaps are the same for every recipient.
  if (/\{\{\s*name\s*\}\}/.test(JSON.stringify(value))) return 'imagemapでは{{name}}を使えません';
  // Same precedence as the sender: broadcast altText, payload altText, then a default.
  const sentAltText = broadcastAltText || altText;
  if (sentAltText && !isText(sentAltText, 1500)) return 'imagemapのaltTextは1500文字以内で指定してください';
  if ('video' in value) return 'imagemapの動画には対応していません';
  if (!Array.isArray(actions) || actions.length < 1 || actions.length > 50 || !actions.every(action => isImagemapAction(action, { width: 1040, height: size.height as number }))) {
    return 'imagemapのactionsは正しい形式で1〜50件指定してください（linkUriの日本語などはパーセントエンコードしてください）';
  }
  return null;
}
