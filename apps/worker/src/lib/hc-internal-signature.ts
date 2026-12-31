import { timingSafeEqualString } from '@line-crm/shared';

/**
 * Signature check for the control-plane-only read endpoint (`routes/hc-internal.ts`).
 *
 * The hosted control plane and this Worker already share one per-deployment secret,
 * `ADMIN_SSO_SECRET`. A request is accepted when it carries
 *
 *   X-HC-Timestamp: <unix ms>
 *   X-HC-Signature: base64( HMAC-SHA256( key = ADMIN_SSO_SECRET (UTF-8),
 *                                        message = "hc-internal.v1\n<ts>\n<METHOD>\n<path>" ) )
 *
 * The message starts with a fixed label and contains newlines, so it can never be
 * confused with an admin SSO token (whose signed message is one base64url segment).
 * Nothing here grants an admin session: the endpoint only returns times and booleans.
 */
export const HC_INTERNAL_LABEL = 'hc-internal.v1';
/** A signed request is valid for this long around the Worker's clock. */
export const HC_INTERNAL_MAX_SKEW_MS = 5 * 60_000;
const MIN_SECRET_LENGTH = 32;

const encoder = new TextEncoder();

export function hcInternalMessage(timestampMs: number, method: string, path: string): string {
  return `${HC_INTERNAL_LABEL}\n${timestampMs}\n${method.toUpperCase()}\n${path}`;
}

export async function signHcInternal(secret: string, timestampMs: number, method: string, path: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(hcInternalMessage(timestampMs, method, path))));
  let binary = '';
  for (const byte of mac) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export type HcInternalVerdict = 'ok' | 'not_configured' | 'unauthorized';

/** `not_configured` = this deployment has no control-plane secret; the endpoint does not exist here. */
export async function verifyHcInternal(
  secret: string | undefined, request: Request, nowMs: number = Date.now(),
): Promise<HcInternalVerdict> {
  if (typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) return 'not_configured';
  const rawTimestamp = request.headers.get('X-HC-Timestamp') ?? '';
  const signature = request.headers.get('X-HC-Signature') ?? '';
  if (!/^[0-9]{13}$/.test(rawTimestamp) || signature.length < 16 || signature.length > 128) return 'unauthorized';
  const timestamp = Number(rawTimestamp);
  if (Math.abs(nowMs - timestamp) > HC_INTERNAL_MAX_SKEW_MS) return 'unauthorized';
  const expected = await signHcInternal(secret, timestamp, request.method, new URL(request.url).pathname);
  return (await timingSafeEqualString(signature, expected)) ? 'ok' : 'unauthorized';
}
