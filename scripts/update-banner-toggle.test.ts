import { describe, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const updateBanner = readFileSync(
  resolve(root, 'apps/web/src/components/update/update-banner.tsx'),
  'utf8',
);

const updateClient = readFileSync(
  resolve(root, 'apps/web/src/lib/update-client.ts'),
  'utf8',
);

describe('update banner deployment toggle', () => {
  test('custom client builds can disable the fork/update banner at build time', () => {
    expect(updateBanner).toContain('NEXT_PUBLIC_UPDATE_BANNER_ENABLED');
    expect(updateBanner).toContain("!== 'false'");
    expect(updateBanner).toContain('if (!updateBannerEnabled) return');
    expect(updateBanner).toContain('detectFork(current, manifest)');

    // 無効化の早期 return は、版・manifest の取得より前に無ければ意味がない
    // （無効にしたビルドでは Worker へ一切問い合わせない）。
    const guardAt = updateBanner.indexOf('if (!updateBannerEnabled) return');
    const versionAt = updateBanner.indexOf('getCurrentVersionCached()');
    const manifestAt = updateBanner.indexOf('getManifest()');
    expect(versionAt).toBeGreaterThan(guardAt);
    expect(manifestAt).toBeGreaterThan(guardAt);
  });

  test('the banner compares the running Worker version, shared with the sidebar footer', () => {
    expect(updateBanner).toContain('const current = await getCurrentVersionCached()');
    // ビルド時に焼いた版（APP_VERSION）を manifest 照合に使ってはいけない。
    expect(updateBanner).not.toContain('process.env.APP_VERSION');

    // 共有の口は `/admin/version` を読む getCurrentVersion() の薄い包み。
    expect(updateClient).toContain('`${apiUrl()}/admin/version`');
    expect(updateClient).toMatch(
      /export function getCurrentVersionCached\(\)[\s\S]*?getCurrentVersion\(\)\.finally\(/,
    );
  });
});
