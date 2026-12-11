// プラグインマーケット掲載申請の検証・申請文生成（fetch を注入できるのでテストしやすい）

export interface Submission {
  name: string
  version: string
  summary: string
  sourceUrl: string
  license: string
  guideUrl: string
  compatibility: string
  dataAccess: string
  maintainer: string
}

export interface Finding {
  level: 'error' | 'warn' | 'ok'
  code: string
  message: string
}

const SECRET_PATTERNS: Array<[string, RegExp]> = [
  ['長い英数字のトークン', /\b[A-Za-z0-9+/]{60,}={0,2}\b/],
  ['sk- 形式のAPIキー', /\bsk-[A-Za-z0-9_-]{16,}\b/],
  ['Bearer トークン', /Bearer\s+[A-Za-z0-9._-]{16,}/],
  ['秘密鍵', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
]

export function isGithubUrl(u: string): boolean {
  try {
    const p = new URL(u)
    return p.protocol === 'https:' && p.hostname === 'github.com' && p.pathname.split('/').filter(Boolean).length >= 2
  } catch {
    return false
  }
}

export function parseGithubRepo(u: string): { owner: string; repo: string; path: string } | null {
  if (!isGithubUrl(u)) return null
  const parts = new URL(u).pathname.split('/').filter(Boolean)
  const [owner, repo, kind, , ...rest] = parts
  return { owner, repo: repo.replace(/\.git$/, ''), path: kind === 'tree' || kind === 'blob' ? rest.join('/') : '' }
}

/** 申請文そのものの検証。公開Issueになるので秘密情報も検出する。 */
export function validateSubmission(s: Submission): Finding[] {
  const out: Finding[] = []
  const need = (ok: boolean, code: string, msg: string) =>
    out.push({ level: ok ? 'ok' : 'error', code, message: ok ? `${code}: OK` : msg })
  need(s.name.trim().length >= 2, 'name', 'プラグイン名が短すぎます')
  need(/^\d+\.\d+\.\d+/.test(s.version.trim()), 'version', 'バージョンは 0.1.0 のような形式にしてください')
  need(s.summary.trim().length >= 40, 'summary', '解決する課題・できることを40字以上で書いてください（誰の何が楽になるか）')
  need(isGithubUrl(s.sourceUrl), 'sourceUrl', 'ソースURLは https://github.com/<owner>/<repo> 形式にしてください')
  need(/\b(MIT|Apache-2\.0|BSD-[23]-Clause|ISC|MPL-2\.0|GPL-3\.0)\b/i.test(s.license), 'license', 'ライセンス（MIT など）を明記してください')
  need(/^https:\/\//.test(s.guideUrl), 'guideUrl', '導入・停止手順は https のURLで指定してください')
  need(/@line-harness\/sdk|sdk\s*[@:]?\s*v?0\.\d+\.\d+/i.test(s.compatibility), 'compatibility.sdk', '動作確認した @line-harness/sdk のバージョンを書いてください')
  need(/(本体|L Harness|LineHarness)[^\n]*\d+\.\d+/i.test(s.compatibility), 'compatibility.core', '動作確認した L Harness 本体のバージョンを書いてください')
  need(/(停止|削除|残る|残りません)/.test(s.dataAccess), 'dataAccess.stop', '停止後に残るデータを書いてください')
  need(/(キー|secret|トークン|外部送信|API)/i.test(s.dataAccess), 'dataAccess.keys', '必要なキーと外部送信先を書いてください（キー自体は書かない）')
  need(s.maintainer.trim().length >= 3, 'maintainer', '作者名・サポート窓口URLを書いてください')
  const all = Object.values(s).join('\n')
  for (const [label, re] of SECRET_PATTERNS) {
    if (re.test(all)) out.push({ level: 'error', code: 'secret', message: `公開Issueになります。${label}に見える文字列が含まれています。消してください` })
  }
  if (/api\.line\.me/.test(all)) {
    out.push({ level: 'warn', code: 'direct-line-api', message: 'api.line.me を直接呼ぶ実装は掲載方針（本体経由で送信）に合わない可能性があります' })
  }
  return out
}

export type Fetcher = (url: string) => Promise<{ ok: boolean; status: number; text(): Promise<string>; json(): Promise<unknown> }>

/** ソースリポジトリを読み取りだけで点検する。 */
export async function checkRepository(sourceUrl: string, fetcher: Fetcher): Promise<Finding[]> {
  const out: Finding[] = []
  const r = parseGithubRepo(sourceUrl)
  if (!r) return [{ level: 'error', code: 'repo', message: 'GitHub のURLとして読めません' }]
  const base = r.path ? `${r.path.replace(/\/$/, '')}/` : ''
  const meta = await fetcher(`https://api.github.com/repos/${r.owner}/${r.repo}`)
  if (!meta.ok) return [{ level: 'error', code: 'repo', message: `リポジトリを取得できません（HTTP ${meta.status}）。非公開か存在しません` }]
  const m = (await meta.json()) as { license?: { spdx_id?: string } | null; archived?: boolean; pushed_at?: string; default_branch?: string }
  out.push(
    m.license?.spdx_id && m.license.spdx_id !== 'NOASSERTION'
      ? { level: 'ok', code: 'repo.license', message: `ライセンス: ${m.license.spdx_id}` }
      : { level: 'error', code: 'repo.license', message: 'LICENSE ファイルが見つかりません' },
  )
  if (m.archived) out.push({ level: 'error', code: 'repo.archived', message: 'アーカイブ済みです' })
  if (m.pushed_at && Date.now() - Date.parse(m.pushed_at) > 180 * 86400_000) {
    out.push({ level: 'warn', code: 'repo.stale', message: '180日以上更新がありません' })
  }
  const raw = (p: string) => `https://raw.githubusercontent.com/${r.owner}/${r.repo}/${m.default_branch ?? 'main'}/${base}${p}`
  const readme = await fetcher(raw('README.md'))
  if (!readme.ok) {
    out.push({ level: 'error', code: 'repo.readme', message: 'README.md がありません' })
  } else {
    const t = await readme.text()
    out.push(/停止|無効化|アンインストール|stop|disable/i.test(t)
      ? { level: 'ok', code: 'repo.readme.stop', message: 'README に停止手順があります' }
      : { level: 'warn', code: 'repo.readme.stop', message: 'README に停止手順が見当たりません' })
    out.push(/DRY_RUN|確認モード|dry.?run/i.test(t)
      ? { level: 'ok', code: 'repo.readme.dryrun', message: '確認モード（DRY_RUN）の記載があります' }
      : { level: 'warn', code: 'repo.readme.dryrun', message: '確認モード（DRY_RUN）の記載が見当たりません' })
  }
  const pkgRes = await fetcher(raw('package.json'))
  if (pkgRes.ok) {
    const pkg = (await pkgRes.json()) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }
    const v = pkg.dependencies?.['@line-harness/sdk'] ?? pkg.devDependencies?.['@line-harness/sdk']
    if (!v) out.push({ level: 'warn', code: 'repo.sdk', message: '@line-harness/sdk への依存が見当たりません' })
    else if (/^[\^~><*]|latest/.test(v)) out.push({ level: 'warn', code: 'repo.sdk.pin', message: `SDKが固定されていません（${v}）。0.24.0 のように固定してください` })
    else out.push({ level: 'ok', code: 'repo.sdk.pin', message: `SDKを固定しています（${v}）` })
  } else {
    out.push({ level: 'warn', code: 'repo.package', message: 'package.json がありません（Node 以外の実装なら問題ありません）' })
  }
  return out
}

/** GitHub Issue フォーム（plugin-submission.yml）と同じ見出しの本文。 */
export function buildIssueBody(s: Submission): { title: string; body: string } {
  const sec = (label: string, v: string) => `### ${label}\n\n${v.trim()}\n`
  return {
    title: `[Plugin] ${s.name.trim()}`,
    body: [
      sec('プラグイン名・バージョン', `${s.name} ${s.version}`),
      sec('解決する課題・できること', s.summary),
      sec('ソースコードURL・ライセンス', `${s.sourceUrl} ／${s.license}`),
      sec('導入・停止手順のURL', s.guideUrl),
      sec('動作確認した本体・SDK・実行環境のバージョン', s.compatibility),
      sec('使用するAPI・データ・外部送信先', s.dataAccess),
      sec('作者名・サポート窓口URL', s.maintainer),
    ].join('\n'),
  }
}

export function summarize(findings: Finding[]): { ok: boolean; errors: number; warnings: number } {
  const errors = findings.filter(f => f.level === 'error').length
  return { ok: errors === 0, errors, warnings: findings.filter(f => f.level === 'warn').length }
}
