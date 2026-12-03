import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const dbMocks = {
  getActiveAdPlatforms: vi.fn(),
  getLatestRefTrackingPerClickId: vi.fn(),
  logAdConversion: vi.fn().mockResolvedValue(undefined),
};
vi.mock('@line-crm/db', () => dbMocks);

const { sendAdConversions } = await import('./ad-conversion.js');

const DB = {} as D1Database;
const platforms = [
  { id: 'P-meta', name: 'meta', config: '{"pixel_id":"1","access_token":"t"}' },
  { id: 'P-google', name: 'google', config: '{"customer_id":"2"}' },
  { id: 'P-tiktok', name: 'tiktok', config: '{}' },
];
const empty = { fbclid: null, gclid: null, twclid: null, ttclid: null };
const sent = () =>
  dbMocks.logAdConversion.mock.calls.map((c) => [c[1].platformId, c[1].clickId, c[1].status]);

describe('sendAdConversions — latest touch per platform', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbMocks.getActiveAdPlatforms.mockResolvedValue(platforms);
    // newest first
    dbMocks.getLatestRefTrackingPerClickId.mockResolvedValue([
      { ...empty, fbclid: 'FB-new' },
      { ...empty, gclid: 'G-old' },
    ]);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('sends each platform its own latest click ID and skips platforms without one', async () => {
    await sendAdConversions(DB, 'F-1', 'Lead');
    expect(sent()).toEqual([
      ['P-meta', 'FB-new', 'sent'],
      ['P-google', 'G-old', 'sent'],
    ]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('sends only to the requested platform and reports the outcome', async () => {
    expect(await sendAdConversions(DB, 'F-1', 'Lead', undefined, 'meta')).toEqual([
      { platform: 'meta', status: 'sent' },
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reports nothing sent when the requested platform has no click ID', async () => {
    expect(await sendAdConversions(DB, 'F-1', 'Lead', undefined, 'tiktok')).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports a failed send', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('no', { status: 400 })));
    expect(await sendAdConversions(DB, 'F-1', 'Lead', undefined, 'meta')).toEqual([
      { platform: 'meta', status: 'failed' },
    ]);
  });
});
