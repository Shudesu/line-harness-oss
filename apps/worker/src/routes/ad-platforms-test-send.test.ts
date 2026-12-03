import { describe, it, expect, vi, beforeEach } from 'vitest';

const dbMocks = {
  getAdPlatformByName: vi.fn().mockResolvedValue({ id: 'P-meta', name: 'meta' }),
};
vi.mock('@line-crm/db', () => dbMocks);
const sendAdConversions = vi.fn();
vi.mock('../services/ad-conversion.js', () => ({ sendAdConversions }));
vi.mock('../middleware/authorized-router.js', async () => {
  const { Hono } = await import('hono');
  return { createAuthorizedRouter: () => new Hono() };
});

const { adPlatforms } = await import('./ad-platforms.js');

const testSend = () =>
  adPlatforms.request(
    '/api/ad-platforms/test',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'meta', eventName: 'Lead', friendId: 'F-1' }),
    },
    { DB: {} },
  );

describe('POST /api/ad-platforms/test', () => {
  beforeEach(() => sendAdConversions.mockReset());

  it.each([
    [[{ platform: 'meta', status: 'sent' }], 200, true],
    [[], 422, false],
    [[{ platform: 'meta', status: 'failed' }], 502, false],
  ])('reports the outcome %j as %i', async (results, status, success) => {
    sendAdConversions.mockResolvedValue(results);
    const res = await testSend();
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ success });
    expect(sendAdConversions).toHaveBeenCalledWith({}, 'F-1', 'Lead', undefined, 'meta');
  });
});
