import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const dbMocks = {
  getActiveAdPlatforms: vi.fn(),
  getRefTrackingByFriend: vi.fn(),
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

describe('sendAdConversions — latest touch per platform', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbMocks.getActiveAdPlatforms.mockResolvedValue(platforms);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('does not let a newer click from another platform hide an older one', async () => {
    // newest first, as getRefTrackingByFriend returns them
    dbMocks.getRefTrackingByFriend.mockResolvedValue([
      { ...empty },
      { ...empty, fbclid: 'FB-new' },
      { ...empty, gclid: 'G-old' },
      { ...empty, fbclid: 'FB-old' },
    ]);

    await sendAdConversions(DB, 'F-1', 'Lead');

    expect(dbMocks.logAdConversion.mock.calls.map((c) => [c[1].platformId, c[1].clickId, c[1].status])).toEqual([
      ['P-meta', 'FB-new', 'sent'],
      ['P-google', 'G-old', 'sent'],
    ]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does nothing when no touch has a click ID', async () => {
    dbMocks.getRefTrackingByFriend.mockResolvedValue([{ ...empty }]);
    await sendAdConversions(DB, 'F-1', 'Lead');
    expect(dbMocks.getActiveAdPlatforms).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});
