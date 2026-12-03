import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const dbMocks = {
  getActiveAdPlatforms: vi.fn(),
  getLatestRefTrackingByClickId: vi.fn(),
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
const latest: Record<string, Record<string, string>> = {
  fbclid: { fbclid: 'FB-new' },
  gclid: { gclid: 'G-old' },
};
const sent = () =>
  dbMocks.logAdConversion.mock.calls.map((c) => [c[1].platformId, c[1].clickId, c[1].status]);

describe('sendAdConversions — latest touch per platform', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbMocks.getActiveAdPlatforms.mockResolvedValue(platforms);
    dbMocks.getLatestRefTrackingByClickId.mockImplementation(
      async (_db: unknown, _friendId: string, type: string) => latest[type] ?? null,
    );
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

  it('sends only to the requested platform', async () => {
    await sendAdConversions(DB, 'F-1', 'Lead', undefined, 'meta');
    expect(sent()).toEqual([['P-meta', 'FB-new', 'sent']]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(dbMocks.getLatestRefTrackingByClickId).toHaveBeenCalledTimes(1);
  });
});
