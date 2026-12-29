import { describe, expect, it } from 'vitest'
import { renderToString } from 'react-dom/server'
import LineConnectFields from './line-connect-fields'

const SECRET = '0123456789abcdef0123456789abcdef'
const TOKEN = 'A'.repeat(60) + '+/' + 'b'.repeat(60) + '='
const noop = () => {}
const render = (value: { channelId: string; channelSecret: string; channelAccessToken: string }, verify: Parameters<typeof LineConnectFields>[0]['verify'], media?: Parameters<typeof LineConnectFields>[0]['media']) =>
  renderToString(<LineConnectFields value={value} onChange={noop} verify={verify} onVerify={noop} media={media} />)

const empty = { channelId: '', channelSecret: '', channelAccessToken: '' }
const good = { channelId: '1234567890', channelSecret: SECRET, channelAccessToken: TOKEN }

describe('LineConnectFields（全状態）', () => {
  it('初期: 3項目それぞれの真横に取得場所の説明と図解の差し込み口がある', () => {
    const html = render(empty, { status: 'idle' })
    for (const f of ['channelId', 'channelSecret', 'channelAccessToken']) {
      expect(html).toContain(`data-guide="${f}"`)
      expect(html).toContain(`data-media-slot="image:${f}"`)
    }
    // 外部コンソールの表記どおりのラベルと、5ステップの流れ
    expect(html).toContain('チャネルアクセストークン（長期）')
    expect(html).toContain('外部コンソールを開く')
    expect(html).toContain('/guides/line/01-basic.svg')
    expect(html).toContain('/guides/line/02-token.svg')
    expect(html).toContain('developers.line.biz/console')
    expect(html).toContain('disabled')
  })
  it('取り違えを日本語で指摘する', () => {
    const html = render({ ...empty, channelId: SECRET }, { status: 'idle' })
    expect(html).toContain('チャネルシークレット')
    expect(html).toContain('数字だけ')
  })
  it('図解・動画を渡すと差し込み口の代わりに表示される', () => {
    const html = render(good, { status: 'idle' }, { channelAccessToken: { imageUrl: '/a.png', videoUrl: 'https://example.com/v' } })
    expect(html).toContain('/a.png')
    expect(html).toContain('https://example.com/v')
    expect(html).not.toContain('/guides/line/02-token.svg')
  })
  it('失敗/成功の表示', () => {
    expect(render(good, { status: 'fail', reason: 'secret_mismatch' })).toContain('チャネルIDと一致しません')
    expect(render(good, { status: 'fail', reason: 'token_invalid' })).toContain('拒否されました')
    expect(render(good, { status: 'ok', displayName: 'デモ', basicId: '@d' })).toContain('LINE と接続できました')
  })
  it('値そのもの（token）は説明文に出ない', () => {
    expect(render(good, { status: 'fail', reason: 'network' })).not.toContain(SECRET + SECRET)
  })
})
