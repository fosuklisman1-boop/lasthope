import { describe, it, expect, vi } from 'vitest'

// Prevent the top-level supabase client creation from failing in the test environment
vi.mock('./supabase', () => ({
  createServerClient: vi.fn(),
  supabase: {},
}))

import { getTrustedClientIp, getClientIp, checkRateLimit } from './rate-limit'
import { createServerClient } from './supabase'

function req(headers: Record<string,string>) {
  return { headers: { get: (k: string) => headers[k.toLowerCase()] ?? null } } as unknown as Request
}

describe('getTrustedClientIp', () => {
  it('prefers x-vercel-forwarded-for over client x-forwarded-for', () => {
    expect(getTrustedClientIp(req({ 'x-vercel-forwarded-for': '9.9.9.9', 'x-forwarded-for': '1.1.1.1' }))).toBe('9.9.9.9')
  })
  it('falls back to x-real-ip, then unknown', () => {
    expect(getTrustedClientIp(req({ 'x-real-ip': '8.8.8.8' }))).toBe('8.8.8.8')
    expect(getTrustedClientIp(req({}))).toBe('unknown')
  })
  it('ignores spoofed leftmost x-forwarded-for when a trusted header exists', () => {
    expect(getTrustedClientIp(req({ 'x-vercel-forwarded-for': '9.9.9.9', 'x-forwarded-for': 'evil' }))).toBe('9.9.9.9')
  })
})

describe('getClientIp (legacy name, now the trusted implementation)', () => {
  it('never returns the client-controlled left-most x-forwarded-for entry', () => {
    expect(getClientIp(req({ 'x-forwarded-for': '6.6.6.6, 203.0.113.7' }))).toBe('203.0.113.7')
  })
  it('prefers the platform header over x-forwarded-for', () => {
    expect(getClientIp(req({ 'x-forwarded-for': '6.6.6.6', 'x-vercel-forwarded-for': '9.9.9.9' }))).toBe('9.9.9.9')
  })
})

describe('checkRateLimit failure mode', () => {
  const rpcResult = (r: { data: any; error: any }) => ({ rpc: () => ({ single: async () => r }) })

  it('fails OPEN by default when the RPC errors (payments unaffected)', async () => {
    vi.mocked(createServerClient).mockReturnValue(rpcResult({ data: null, error: { code: '08006' } }) as any)
    expect(await checkRateLimit('k', 5, 60)).toMatchObject({ allowed: true })
  })

  it('fails CLOSED when asked to', async () => {
    vi.mocked(createServerClient).mockReturnValue(rpcResult({ data: null, error: { code: '08006' } }) as any)
    expect(await checkRateLimit('k', 5, 60, { failClosed: true })).toMatchObject({ allowed: false, remaining: 0 })
  })

  it('fails CLOSED when the client itself throws', async () => {
    vi.mocked(createServerClient).mockImplementation(() => { throw new Error('boom') })
    expect(await checkRateLimit('k', 5, 60, { failClosed: true })).toMatchObject({ allowed: false })
    expect(await checkRateLimit('k', 5, 60)).toMatchObject({ allowed: true })
  })

  it('passes a real decision through unchanged', async () => {
    vi.mocked(createServerClient).mockReturnValue(rpcResult({ data: { allowed: false, remaining: 0, retry_after_seconds: 30 }, error: null }) as any)
    expect(await checkRateLimit('k', 5, 60, { failClosed: true })).toEqual({ allowed: false, remaining: 0, retryAfterSeconds: 30 })
  })
})
