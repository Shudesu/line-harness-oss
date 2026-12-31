import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const source = readFileSync(new URL('./friend-info-sidebar.tsx', import.meta.url), 'utf8')

describe('friend info display settings', () => {
  it('does not let a late initial read overwrite saved settings', () => {
    expect(source).toContain('!displaySettingsSaved.current && res.success')
    expect(source).toMatch(/onSaved=\{\(saved\) => \{\s*displaySettingsSaved\.current = true/)
  })
})
