import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Cloud は管理画面を /console 配下で配る。素の <a href="/..."> と kumo の LinkButton
// （中身は素の <a>）には basePath が付かず、別アプリ（LIFF）の「読み込み中...」に飛ぶ。
const src = fileURLToPath(new URL('..', import.meta.url))
const files = (readdirSync(src, { recursive: true }) as string[])
  .filter((f) => f.endsWith('.tsx') && !f.endsWith('.test.tsx'))

describe('管理画面内のリンクは basePath が付く形で書く', () => {
  it.each([
    ['素の <a> の絶対パス', /<a\s[^>]*href=\{?\s*["'`]\/(?!\/)/],
    ['LinkButton の絶対パス', /<LinkButton\s[^>]*href=\{?\s*["'`]\/(?!\/)/],
  ])('%s が無い', (_label, pattern) => {
    expect(files.length).toBeGreaterThan(50)
    expect(files.filter((f) => pattern.test(readFileSync(join(src, f), 'utf8')))).toEqual([])
  })
})
