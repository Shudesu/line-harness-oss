import { createLiffQueryReader } from './liff-query.js';

/** /api/liff/link body field -> query parameter on the LIFF URL. */
const CLICK_ID_PARAMS = {
  fbclid: 'fbclid',
  gclid: 'gclid',
  twclid: 'twclid',
  ttclid: 'ttclid',
  utmSource: 'utm_source',
  utmMedium: 'utm_medium',
  utmCampaign: 'utm_campaign',
} as const;

type ClickIdField = keyof typeof CLICK_ID_PARAMS;

const FIELDS = Object.keys(CLICK_ID_PARAMS) as ClickIdField[];

/** Longer values are dropped, not truncated: a cut-off click ID cannot be matched. */
const MAX_CLICK_ID_LENGTH = 1024;

function liffQuery(search: string) {
  const params = new URLSearchParams(search);
  return createLiffQueryReader((key) => params.get(key) ?? undefined);
}

/**
 * Client side: read ref with the same fallback as the click IDs. /api/liff/link
 * only writes ref_tracking when ref is present, so the two must not diverge.
 */
export function readLiffRef(search: string): string | null {
  return liffQuery(search).optional('ref') ?? null;
}

/** Client side: read click IDs / UTM from the LIFF URL, falling back to liff.state. */
export function readClickIds(search: string): Partial<Record<ClickIdField, string>> {
  const query = liffQuery(search);
  const result: Partial<Record<ClickIdField, string>> = {};
  for (const field of FIELDS) {
    const value = query(CLICK_ID_PARAMS[field]);
    if (value) result[field] = value;
  }
  return result;
}

/**
 * Server side: the request body is untrusted. A non-string value would make the
 * D1 bind throw and lose the whole ref_tracking row, so store null instead.
 */
export function sanitizeClickIds(body: object): Record<ClickIdField, string | null> {
  const input = body as Partial<Record<ClickIdField, unknown>>;
  const result = {} as Record<ClickIdField, string | null>;
  for (const field of FIELDS) {
    const value = input[field];
    result[field] =
      typeof value === 'string' && value && value.length <= MAX_CLICK_ID_LENGTH ? value : null;
  }
  return result;
}
