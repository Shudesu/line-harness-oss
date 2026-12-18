import { describe, it, expect } from 'vitest';
import { readClickIds, readLiffRef, sanitizeClickIds } from './liff-click-ids.js';

describe('readClickIds', () => {
  it('reads click IDs and UTM from the top-level query', () => {
    expect(readClickIds('?ref=a&fbclid=FB1&utm_source=meta&utm_medium=cpc&utm_campaign=c1')).toEqual({
      fbclid: 'FB1',
      utmSource: 'meta',
      utmMedium: 'cpc',
      utmCampaign: 'c1',
    });
  });

  it('falls back to the liff.state query and ignores its fragment', () => {
    const state = encodeURIComponent('/?ref=a&gclid=G1&ttclid=T1#section');
    expect(readClickIds(`?liff.state=${state}`)).toEqual({ gclid: 'G1', ttclid: 'T1' });
  });

  it('prefers the direct value over liff.state', () => {
    const state = encodeURIComponent('?twclid=inner');
    expect(readClickIds(`?twclid=outer&liff.state=${state}`)).toEqual({ twclid: 'outer' });
  });

  it('ignores a liff.state that is not a relative path', () => {
    const state = encodeURIComponent('https://example.com/?fbclid=X');
    expect(readClickIds(`?liff.state=${state}`)).toEqual({});
  });

  it('returns nothing when there are no click IDs', () => {
    expect(readClickIds('?ref=a&fbclid=')).toEqual({});
  });
});

describe('readLiffRef', () => {
  it('reads ref from liff.state together with the click IDs', () => {
    const search = `?liff.state=${encodeURIComponent('?ref=cg-a&fbclid=FB1')}`;
    expect(readLiffRef(search)).toBe('cg-a');
    expect(readClickIds(search)).toEqual({ fbclid: 'FB1' });
  });

  it('prefers the direct ref and returns null when absent', () => {
    expect(readLiffRef(`?ref=outer&liff.state=${encodeURIComponent('?ref=inner')}`)).toBe('outer');
    expect(readLiffRef('?fbclid=FB1')).toBeNull();
  });
});

describe('sanitizeClickIds', () => {
  it('nulls non-string, empty and oversized values', () => {
    expect(
      sanitizeClickIds({
        fbclid: { nested: true },
        gclid: 123,
        twclid: '',
        ttclid: 'x'.repeat(1025),
        utmSource: ['meta'],
        utmMedium: 'x'.repeat(1024),
      }),
    ).toEqual({
      fbclid: null,
      gclid: null,
      twclid: null,
      ttclid: null,
      utmSource: null,
      utmMedium: 'x'.repeat(1024),
      utmCampaign: null,
    });
  });
});
