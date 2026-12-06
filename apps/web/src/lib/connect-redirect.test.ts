import { describe, expect, it } from 'vitest'
import { claimConnectRedirect } from './connect-redirect'

describe('claimConnectRedirect', () => {
  it('redirects only the first time, so the dashboard stays reachable', () => {
    const data = new Map<string, string>()
    const store = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value) },
    }
    expect(claimConnectRedirect(() => store)).toBe(true)
    expect(claimConnectRedirect(() => store)).toBe(false)
  })

  it('does not redirect when storage is unavailable', () => {
    expect(claimConnectRedirect(() => { throw new Error('blocked') })).toBe(false)
  })
})
