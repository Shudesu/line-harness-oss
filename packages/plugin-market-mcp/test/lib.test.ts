import { describe, expect, it } from 'vitest'
import { buildIssueBody, checkRepository, summarize, validateSubmission, type Submission } from '../src/lib'

const good: Submission = {
  name: '来店実績同期',
  version: '0.1.0',
  summary: '来店実績を友だちのメタデータに同期して、条件タグ付けにつなげる独立Workerです。',
  sourceUrl: 'https://github.com/a/b',
  license: 'MIT',
  guideUrl: 'https://github.com/a/b#readme',
  compatibility: 'L Harness 本体 0.24.3 / @line-harness/sdk 0.24.0 / Node 22',
  dataAccess: 'APIキーは Worker secret。外部送信なし。停止後は同期済みの値が残ります。',
  maintainer: 'a https://example.com',
}

describe('validateSubmission', () => {
  it('正しい申請は通る', () => expect(summarize(validateSubmission(good)).ok).toBe(true))
  it('秘密情報を検出する', () => {
    const f = validateSubmission({ ...good, dataAccess: good.dataAccess + ' sk-abcdefghijklmnopqrstuv' })
    expect(f.some(x => x.code === 'secret')).toBe(true)
  })
  it('本体が発行するキーを検出する', () => {
    for (const prefix of ['lhk_', 'lhm_', 'lhs_']) {
      const f = validateSubmission({ ...good, dataAccess: `${good.dataAccess} ${prefix}${'x'.repeat(43)}` })
      expect(f.some(x => x.code === 'secret')).toBe(true)
    }
  })
  it('SDKの版を本体の版として数えない', () => {
    const f = validateSubmission({ ...good, compatibility: 'L Harness integration using @line-harness/sdk 0.24.0' })
    expect(f.find(x => x.code === 'compatibility.core')?.level).toBe('error')
  })
  it('SDK名だけではSDKの版にならない', () => {
    const f = validateSubmission({ ...good, compatibility: 'L Harness 本体 0.24.3 / @line-harness/sdk' })
    expect(f.find(x => x.code === 'compatibility.sdk')?.level).toBe('error')
  })
  it('既存の申請の書き方は通る', () => {
    for (const compatibility of [
      'L Harness 本体 v0.24.3（build 492b8bd）\n@line-harness/sdk 0.24.0',
      '- LineHarness: 0.24.x\n- @line-harness/sdk: 0.24.0 固定',
      '- L Harness 本体 0.24.1\n- `@line-harness/sdk` 0.24.0',
    ]) expect(summarize(validateSubmission({ ...good, compatibility })).ok).toBe(true)
  })
  it('認証情報入りのURLを検出する', () => {
    for (const patch of [
      { sourceUrl: 'https://user:pass@github.com/a/b' },
      { guideUrl: 'https://token@example.com/guide' },
    ]) expect(validateSubmission({ ...good, ...patch }).some(x => x.code === 'secret')).toBe(true)
  })
  it('設定名に続くチャネルシークレットを検出する', () => {
    const fake = '0123456789abcdef'.repeat(2)
    for (const v of [`LINE_CHANNEL_SECRET=${fake}`, `Channel secret: ${fake}`, `チャネルシークレットは\n${fake}`]) {
      expect(validateSubmission({ ...good, dataAccess: `${good.dataAccess} ${v}` }).some(x => x.code === 'secret')).toBe(true)
    }
    const named = validateSubmission({ ...good, dataAccess: `${good.dataAccess} LINE_CHANNEL_SECRET は Worker secret` })
    expect(summarize(named).ok).toBe(true)
  })
  it('中身のないガイドURLは通さない', () => {
    for (const guideUrl of ['https://', 'https://   ', 'http://example.com']) {
      expect(validateSubmission({ ...good, guideUrl }).find(x => x.code === 'guideUrl')?.level).toBe('error')
    }
  })
  it('本体バージョン欠落を検出する', () => {
    expect(summarize(validateSubmission({ ...good, compatibility: 'sdk 0.24.0' })).ok).toBe(false)
  })
})

describe('buildIssueBody', () => {
  it('Issueフォームと同じ見出しになる', () => {
    const b = buildIssueBody(good)
    expect(b.title).toBe('[Plugin] 来店実績同期')
    expect(b.body).toContain('### プラグイン名・バージョン')
    expect(b.body).toContain('### 作者名・サポート窓口URL')
  })
})

describe('checkRepository', () => {
  const mk = (map: Record<string, unknown>) => async (u: string) => {
    const v = map[u]
    return { ok: v != null, status: v != null ? 200 : 404, text: async () => String(v), json: async () => v }
  }
  it('固定されていないSDKを警告する', async () => {
    const f = await checkRepository('https://github.com/a/b', mk({
      'https://api.github.com/repos/a/b': { license: { spdx_id: 'MIT' }, default_branch: 'main', pushed_at: new Date().toISOString() },
      'https://raw.githubusercontent.com/a/b/main/README.md': '停止手順 DRY_RUN',
      'https://raw.githubusercontent.com/a/b/main/package.json': { dependencies: { '@line-harness/sdk': '^0.24.0' } },
    }))
    expect(f.find(x => x.code === 'repo.sdk.pin')?.level).toBe('warn')
    expect(summarize(f).ok).toBe(true)
  })
  const meta = { license: { spdx_id: 'MIT' }, default_branch: 'main' }
  const api = 'https://api.github.com/repos/a/b'
  const sha = 'c0ffee'
  const at = (p: string) => `https://raw.githubusercontent.com/a/b/${sha}/${p}`
  const onBranch = (url: string, map: Record<string, unknown>) =>
    checkRepository(url, mk({ [api]: meta, [`${api}/commits/release/v1`]: { sha }, ...map }))
  const levelOf = (f: Awaited<ReturnType<typeof checkRepository>>, code: string) => f.find(x => x.code === code)?.level
  it('URLで指定された版とフォルダを点検する', async () => {
    for (const url of [
      'https://github.com/a/b/tree/release/v1/plugin',
      'https://github.com/a/b/blob/release/v1/plugin/README.md',
    ]) {
      const f = await onBranch(url, { [at('plugin/README.md')]: '停止手順 DRY_RUN' })
      expect(levelOf(f, 'repo.readme.stop')).toBe('ok')
    }
  })
  it('ライセンスは指定の版・フォルダで判定する', async () => {
    const url = 'https://github.com/a/b/tree/release/v1/plugin'
    // 既定ブランチに MIT があっても、指定の版に無ければエラー
    expect(levelOf(await onBranch(url, {}), 'repo.license')).toBe('error')
    // 同じコミットの直下にあれば可
    expect(levelOf(await onBranch(url, { [`${api}/license?ref=${sha}`]: { license: { spdx_id: 'MIT' } } }), 'repo.license')).toBe('ok')
    // フォルダ自身の LICENSE があれば可
    expect(levelOf(await onBranch(url, { [at('plugin/LICENSE')]: 'MIT' }), 'repo.license')).toBe('ok')
  })
  it('版が曖昧・存在しないURLはエラー', async () => {
    const url = 'https://github.com/a/b/tree/release/v1/plugin'
    for (const f of [
      await onBranch(url, { [`${api}/commits/release`]: { sha: 'other' } }),
      await checkRepository(url, mk({ [api]: meta })),
    ]) expect(levelOf(f, 'repo.ref')).toBe('error')
  })
  it('版を読み取れないURLは既定ブランチで代用しない', async () => {
    const f = await checkRepository('https://github.com/a/b/releases/tag/v1', mk({ 'https://api.github.com/repos/a/b': meta }))
    expect(summarize(f).ok).toBe(false)
  })
  it('完全な版指定だけを固定とみなす', async () => {
    const level = async (v: string) => (await checkRepository('https://github.com/a/b', mk({
      'https://api.github.com/repos/a/b': meta,
      'https://raw.githubusercontent.com/a/b/main/package.json': { dependencies: { '@line-harness/sdk': v } },
    }))).find(x => x.code === 'repo.sdk.pin')?.level
    for (const v of ['0.24.x', '0.24.0 || 0.25.0', '0.24', '0.24.0 - 0.25.0']) expect(await level(v)).toBe('warn')
    for (const v of ['0.24.0', '=0.24.0', '0.25.0-rc.1']) expect(await level(v)).toBe('ok')
  })
  it('存在しないリポジトリはエラー', async () => {
    expect(summarize(await checkRepository('https://github.com/a/b', mk({}))).ok).toBe(false)
  })
})
