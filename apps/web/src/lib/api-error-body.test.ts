import { afterEach, describe, expect, test, vi } from 'vitest'

describe('fetchApi non-2xx responses', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.resetModules() })

  async function failWith(body: string) {
    vi.stubEnv('NEXT_PUBLIC_API_URL', 'https://example.invalid')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 409 })))
    const { fetchApi, ApiError } = await import('./api')
    const error = await fetchApi('/api/line-accounts/a1', { method: 'DELETE' }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    return error as InstanceType<typeof ApiError>
  }

  test('passes the server error field on to ApiError', async () => {
    const error = await failWith(JSON.stringify({ success: false, error: '友だちがいるため削除できません' }))
    expect(error.code).toBe('友だちがいるため削除できません')
    expect(error.message).toContain('友だちがいるため削除できません')
  })

  test('keeps a status-only error for a non-JSON body', async () => {
    const error = await failWith('<html>')
    expect(error.status).toBe(409)
    expect(error.code).toBeUndefined()
  })
})
