import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { buildIssueBody, checkRepository, summarize, validateSubmission, type Fetcher, type Submission } from './lib.js'

const run = promisify(execFile)
const REPO = process.env.PLUGIN_MARKET_REPO ?? 'Shudesu/line-harness-oss'
const fetcher: Fetcher = url =>
  fetch(url, { headers: { 'User-Agent': 'line-harness-plugin-market-mcp', Accept: 'application/vnd.github+json' } })

const submissionShape = {
  name: z.string().describe('プラグイン名'),
  version: z.string().describe('例: 0.1.0'),
  summary: z.string().describe('解決する課題・できること（誰の何が楽になるか）'),
  sourceUrl: z.string().describe('https://github.com/<owner>/<repo>（サブフォルダ可）'),
  license: z.string().describe('例: MIT'),
  guideUrl: z.string().describe('導入・停止手順のURL'),
  compatibility: z.string().describe('動作確認した本体・@line-harness/sdk・実行環境のバージョン、テスト、既知の制限'),
  dataAccess: z.string().describe('使うAPI・必要なキー名（値は書かない）・外部送信先・停止後に残るデータ'),
  maintainer: z.string().describe('作者名・サポート窓口URL'),
}
const text = (v: unknown) => ({ content: [{ type: 'text' as const, text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }] })

const server = new McpServer({ name: 'line-harness-plugin-market', version: '0.1.0' })

server.registerTool('plugin_market_check', {
  description: 'プラグインのGitHubリポジトリを読み取り専用で点検する（LICENSE・README・停止手順・確認モード・SDK固定）。掲載申請の前に呼ぶ。',
  inputSchema: { sourceUrl: z.string() },
}, async ({ sourceUrl }) => {
  const findings = await checkRepository(sourceUrl, fetcher)
  return text({ ...summarize(findings), findings })
})

server.registerTool('plugin_market_validate', {
  description: '掲載申請の内容を検証する（必須項目・バージョン記載・秘密情報の混入）。公開Issueになるため、送る前に必ず通す。',
  inputSchema: submissionShape,
}, async s => {
  const findings = validateSubmission(s as Submission)
  return text({ ...summarize(findings), findings })
})

server.registerTool('plugin_market_submit', {
  description:
    '掲載申請Issueを作る。confirm=false（既定）は検証と申請文の下書きを返すだけで何も送らない。confirm=true は検証と点検が通った場合のみ gh CLI で公開Issueを作成する。作者本人の確認を取ってから confirm=true にすること。',
  inputSchema: { ...submissionShape, confirm: z.boolean().default(false).describe('true で実際に公開Issueを作成') },
}, async ({ confirm, ...s }) => {
  const sub = s as Submission
  const findings = [...validateSubmission(sub), ...(await checkRepository(sub.sourceUrl, fetcher))]
  const sum = summarize(findings)
  const draft = buildIssueBody(sub)
  if (!confirm || !sum.ok) {
    return text({
      submitted: false,
      reason: sum.ok ? 'confirm=false のため下書きのみ（送信していません）' : '検証エラーがあるため送信しません',
      ...sum, findings, draft,
    })
  }
  const { stdout } = await run('gh', ['issue', 'create', '-R', REPO, '--title', draft.title, '--body', draft.body])
  return text({ submitted: true, url: stdout.trim(), ...sum })
})

server.registerTool('plugin_market_list', {
  description: '掲載申請Issueの一覧と状態（審査待ち）を返す。gh CLI が必要。',
  inputSchema: { state: z.enum(['open', 'closed', 'all']).default('open') },
}, async ({ state }) => {
  const { stdout } = await run('gh', [
    'issue', 'list', '-R', REPO, '--state', state, '--search', '[Plugin] in:title',
    '--json', 'number,title,state,createdAt,url,comments', '--limit', '100',
  ])
  return text(JSON.parse(stdout))
})

await server.connect(new StdioServerTransport())
console.error('L Harness Plugin Market MCP running on stdio')
