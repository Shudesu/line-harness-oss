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
  it('存在しないリポジトリはエラー', async () => {
    expect(summarize(await checkRepository('https://github.com/a/b', mk({}))).ok).toBe(false)
  })
})
