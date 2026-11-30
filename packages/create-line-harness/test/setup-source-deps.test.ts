import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  repoPnpm: vi.fn(),
  pinRepoToTag: vi.fn(),
  ensureAuth: vi.fn(),
  wrangler: vi.fn(),
  text: vi.fn(),
  logError: vi.fn(),
  fetchLatestRelease: vi.fn(),
}));

vi.mock('../src/lib/pnpm.js', () => ({ repoPnpm: mocks.repoPnpm }));
vi.mock('../src/steps/check-deps.js', () => ({ checkDeps: vi.fn() }));
vi.mock('../src/steps/auth.js', () => ({ ensureAuth: mocks.ensureAuth, getAccountId: vi.fn() }));
vi.mock('../src/steps/release-bundle.js', () => ({ fetchLatestRelease: mocks.fetchLatestRelease }));
vi.mock('../src/steps/clone-repo.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/steps/clone-repo.js')>(),
  pinRepoToTag: mocks.pinRepoToTag,
}));
vi.mock('../src/lib/wrangler.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/lib/wrangler.js')>(),
  getAccountIds: vi.fn(),
  wrangler: mocks.wrangler,
}));
vi.mock('@clack/prompts', () => ({
  intro: vi.fn(),
  text: mocks.text,
  isCancel: () => false,
  cancel: vi.fn(),
  spinner: () => ({ start: vi.fn(), stop: vi.fn() }),
  log: { warn: vi.fn(), info: vi.fn(), step: vi.fn(), message: vi.fn(), success: vi.fn(), error: mocks.logError },
}));

import { loadState, runSetup, saveState } from '../src/commands/setup.js';
import { getAccountId } from '../src/steps/auth.js';
import { getAccountIds, WranglerError } from '../src/lib/wrangler.js';

describe('setup dependency preparation', () => {
  let repoDir: string;
  const stopBeforeAuth = new Error('stop before Cloudflare authentication');

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getAccountId).mockResolvedValue('selected-account');
    vi.mocked(getAccountIds).mockResolvedValue([]);
    repoDir = mkdtempSync(join(tmpdir(), 'clh-source-deps-'));
    mocks.repoPnpm.mockResolvedValue(undefined);
    mocks.ensureAuth.mockRejectedValue(stopBeforeAuth);
    mocks.fetchLatestRelease.mockResolvedValue({ release: { version: '0.24.0' } });
  });

  afterEach(() => {
    rmSync(repoDir, { recursive: true, force: true });
  });

  it('installs source dependencies before authentication even in an existing checkout', async () => {
    await expect(runSetup(repoDir, { fromSource: true })).rejects.toBe(stopBeforeAuth);
    expect(mocks.repoPnpm).toHaveBeenCalledWith(repoDir, ['install', '--frozen-lockfile'], { cwd: repoDir });
    expect(mocks.repoPnpm.mock.invocationCallOrder[0]).toBeLessThan(mocks.ensureAuth.mock.invocationCallOrder[0]);
    expect(mocks.pinRepoToTag).not.toHaveBeenCalled();
    expect(mocks.fetchLatestRelease).not.toHaveBeenCalled();
  });

  it('stops before authentication when source dependency installation fails', async () => {
    const installError = new Error('dependency installation failed');
    mocks.repoPnpm.mockRejectedValue(installError);
    await expect(runSetup(repoDir, { fromSource: true })).rejects.toBe(installError);
    expect(mocks.ensureAuth).not.toHaveBeenCalled();
  });

  it('keeps official releases on their existing tag-pinning path', async () => {
    await expect(runSetup(repoDir)).rejects.toBe(stopBeforeAuth);
    expect(mocks.pinRepoToTag).toHaveBeenCalledWith(repoDir, '0.24.0');
    expect(mocks.repoPnpm).not.toHaveBeenCalled();
    expect(mocks.pinRepoToTag.mock.invocationCallOrder[0]).toBeLessThan(mocks.ensureAuth.mock.invocationCallOrder[0]);
  });

  it.each([false, true])('stops before project setup when R2 is disabled (saved confirmation: %s)', async (confirmed) => {
    saveState(repoDir, { completedSteps: confirmed ? ['r2billing'] : [] });
    mocks.ensureAuth.mockResolvedValue(undefined);
    const disabled = new WranglerError('wrangler r2 failed', 'Please enable R2 through the Cloudflare Dashboard. [code: 10042]');
    mocks.wrangler.mockRejectedValue(disabled);
    const stop = new Error('setup exited');
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw stop; });
    try {
      await expect(runSetup(repoDir, { fromSource: true })).rejects.toBe(stop);
      expect(exit).toHaveBeenCalledWith(1);
      expect(mocks.wrangler).toHaveBeenCalledOnce();
      expect(mocks.wrangler).toHaveBeenCalledWith(['r2', 'bucket', 'list'], { cwd: join(repoDir, 'apps', 'worker'), input: '' });
      expect(mocks.text.mock.calls).toHaveLength(confirmed ? 0 : 1);
      expect(mocks.logError).toHaveBeenCalledWith(expect.stringContaining('R2 Object Storage を有効化'));
      expect(loadState(repoDir).completedSteps).toEqual(confirmed ? ['r2billing'] : []);
    } finally {
      exit.mockRestore();
    }
  });

  it('continues to the project prompt when the bucket list succeeds with no buckets', async () => {
    mocks.ensureAuth.mockResolvedValue(undefined);
    mocks.wrangler.mockResolvedValue('');
    const stop = new Error('project prompt reached');
    mocks.text.mockResolvedValueOnce('done').mockRejectedValueOnce(stop);

    await expect(runSetup(repoDir, { fromSource: true })).rejects.toBe(stop);
    expect(mocks.wrangler).toHaveBeenCalledOnce();
    expect(mocks.wrangler).toHaveBeenCalledWith(['r2', 'bucket', 'list'], { cwd: join(repoDir, 'apps', 'worker'), input: '' });
    expect(mocks.wrangler.mock.invocationCallOrder[0]).toBeLessThan(mocks.text.mock.invocationCallOrder[1]);
    expect(loadState(repoDir).completedSteps).toContain('r2billing');
  });

  it('leaves bucket creation pending if R2 creation fails after the preflight', async () => {
    saveState(repoDir, {
      completedSteps: ['r2billing', 'credentials', 'liffId', 'database'],
      projectName: 'offline',
      accountId: 'selected-account',
      d1DatabaseName: 'offline',
      d1DatabaseId: 'test-database',
    });
    mocks.ensureAuth.mockResolvedValue(undefined);
    mocks.fetchLatestRelease.mockResolvedValue({
      release: { version: '0.24.0', legacy_mileage_projection_version: 1 },
    });
    mocks.wrangler.mockResolvedValueOnce('').mockRejectedValueOnce(
      new WranglerError('wrangler r2 failed', 'permission denied'),
    );
    const stop = new Error('setup exited');
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw stop; });
    try {
      await expect(runSetup(repoDir)).rejects.toBe(stop);
      expect(exit).toHaveBeenCalledWith(1);
      expect(mocks.wrangler.mock.calls.map(([args]) => args)).toEqual([
        ['r2', 'bucket', 'list'],
        ['r2', 'bucket', 'create', 'offline-images'],
      ]);
      expect(loadState(repoDir).completedSteps).not.toContain('r2');
    } finally {
      exit.mockRestore();
    }
  });
});
