import { describe, expect, it } from 'vitest'
import {
  allFormatOk, checkChannelAccessToken, checkChannelId, checkChannelSecret,
  cleanPasted, explainVerifyFailure, nextActionAfterConnect, CONNECT_STEPS,
} from './line-credentials'

const SECRET = '0123456789abcdef0123456789abcdef'
const TOKEN = 'A'.repeat(60) + '+/' + 'b'.repeat(60) + '='
const ID = '1234567890'

describe('cleanPasted', () => {
  it('空白・改行・全角スペース・引用符を除く', () => {
    expect(cleanPasted(` "${ID}"\n`)).toBe(ID)
    expect(cleanPasted(`ab　cd`)).toBe('abcd')
  })
})

describe('checkChannelId', () => {
  it('空は empty', () => expect(checkChannelId('  ').level).toBe('empty'))
  it('10桁数字は ok', () => expect(checkChannelId(ID).level).toBe('ok'))
  it('secret を貼ったら取り違えを指摘', () => {
    const c = checkChannelId(SECRET)
    expect(c.level).toBe('error')
    expect('message' in c && c.message).toContain('Channel secret')
  })
  it('token を貼ったら取り違えを指摘', () => {
    const c = checkChannelId(TOKEN)
    expect('message' in c && c.message).toContain('access token')
  })
  it('桁数違い・英字混じりは error', () => {
    expect(checkChannelId('123').level).toBe('error')
    expect(checkChannelId('12345abc90').level).toBe('error')
  })
})

describe('checkChannelSecret', () => {
  it('32桁16進は ok', () => expect(checkChannelSecret(SECRET).level).toBe('ok'))
  it('Channel ID を貼ったら指摘', () => {
    const c = checkChannelSecret(ID)
    expect('message' in c && c.message).toContain('Channel ID')
  })
  it('token を貼ったら指摘', () => {
    const c = checkChannelSecret(TOKEN)
    expect('message' in c && c.message).toContain('access token')
  })
  it('長さ不足は文字数つきで error', () => {
    const c = checkChannelSecret('abcd')
    expect('message' in c && c.message).toContain('4文字')
  })
  it('32文字でも16進外は error', () => expect(checkChannelSecret('z'.repeat(32)).level).toBe('error'))
})

describe('checkChannelAccessToken', () => {
  it('100文字超は ok', () => expect(checkChannelAccessToken(TOKEN).level).toBe('ok'))
  it('secret / ID を貼ったら指摘', () => {
    expect(checkChannelAccessToken(SECRET).level).toBe('error')
    expect(checkChannelAccessToken(ID).level).toBe('error')
  })
  it('短い・日本語混じりは error', () => {
    expect(checkChannelAccessToken('A'.repeat(50)).level).toBe('error')
    expect(checkChannelAccessToken('あ' + 'A'.repeat(120)).level).toBe('error')
  })
  it('改行で折り返されて貼られても ok', () => {
    expect(checkChannelAccessToken(TOKEN.slice(0, 50) + '\n' + TOKEN.slice(50)).level).toBe('ok')
  })
})

describe('allFormatOk / explain / next', () => {
  it('3つ揃って ok のときだけ true', () => {
    expect(allFormatOk({ channelId: ID, channelSecret: SECRET, channelAccessToken: TOKEN })).toBe(true)
    expect(allFormatOk({ channelId: ID, channelSecret: '', channelAccessToken: TOKEN })).toBe(false)
  })
  it('全理由に日本語の説明がある', () => {
    for (const r of ['token_invalid', 'secret_mismatch', 'channel_id_mismatch', 'credentials_mismatch', 'network', 'bad_format'] as const) {
      expect(explainVerifyFailure(r).length).toBeGreaterThan(10)
    }
  })
  it('次の一手は常に1つ', () => {
    expect(nextActionAfterConnect({ webhookConfirmed: false, friendCount: 0 }).label).toContain('Webhook')
    expect(nextActionAfterConnect({ webhookConfirmed: true, friendCount: 0 }).label).toContain('友だち追加')
    expect(nextActionAfterConnect({ webhookConfirmed: true, friendCount: 3 }).label).toContain('メッセージ')
  })
  it('手順数は4（AUDIT 表の「後」と一致）', () => expect(CONNECT_STEPS).toHaveLength(4))
})
