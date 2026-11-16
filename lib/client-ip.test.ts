import { describe, it, expect } from 'vitest'
import { clientIpFromHeaders, normalizeIp, ipBucketKey, UNKNOWN_IP } from './client-ip'

function h(headers: Record<string, string>) {
  return { get: (k: string) => headers[k.toLowerCase()] ?? null }
}

describe('clientIpFromHeaders', () => {
  it('prefers x-vercel-forwarded-for over x-real-ip and x-forwarded-for', () => {
    expect(clientIpFromHeaders(h({
      'x-vercel-forwarded-for': '9.9.9.9',
      'x-real-ip': '8.8.8.8',
      'x-forwarded-for': '1.1.1.1',
    }))).toBe('9.9.9.9')
  })

  it('uses x-real-ip when there is no vercel header', () => {
    expect(clientIpFromHeaders(h({ 'x-real-ip': '8.8.8.8', 'x-forwarded-for': '1.1.1.1, 2.2.2.2' }))).toBe('8.8.8.8')
  })

  it('uses the RIGHT-most x-forwarded-for entry, never the spoofable left-most', () => {
    expect(clientIpFromHeaders(h({ 'x-forwarded-for': '6.6.6.6, 203.0.113.7' }))).toBe('203.0.113.7')
  })

  it('ignores a rotating spoofed left-most value (same bucket every time)', () => {
    const a = clientIpFromHeaders(h({ 'x-forwarded-for': '1.2.3.4, 203.0.113.7' }))
    const b = clientIpFromHeaders(h({ 'x-forwarded-for': '5.6.7.8, 203.0.113.7' }))
    expect(a).toBe(b)
  })

  it('falls back to "unknown" when no header is present', () => {
    expect(clientIpFromHeaders(h({}))).toBe('unknown')
  })

  it('falls back to "unknown" for empty / garbage header values', () => {
    expect(clientIpFromHeaders(h({ 'x-forwarded-for': ' , ', 'x-real-ip': '   ' }))).toBe('unknown')
    expect(clientIpFromHeaders(h({ 'x-real-ip': 'not an ip; drop table' }))).toBe('unknown')
  })

  it('skips an invalid trusted header and continues down the precedence list', () => {
    expect(clientIpFromHeaders(h({ 'x-vercel-forwarded-for': 'garbage!', 'x-real-ip': '8.8.8.8' }))).toBe('8.8.8.8')
  })

  it('trims whitespace and skips trailing empty xff entries', () => {
    expect(clientIpFromHeaders(h({ 'x-forwarded-for': '  6.6.6.6 ,  203.0.113.7  , ' }))).toBe('203.0.113.7')
    expect(clientIpFromHeaders(h({ 'x-real-ip': '  8.8.8.8  ' }))).toBe('8.8.8.8')
  })

  it('handles IPv6 (case-folded, bracketed with port)', () => {
    expect(clientIpFromHeaders(h({ 'x-vercel-forwarded-for': '2001:DB8::1' }))).toBe('2001:db8::1')
    expect(clientIpFromHeaders(h({ 'x-forwarded-for': '1.1.1.1, [2001:db8::2]:443' }))).toBe('2001:db8::2')
  })
})

describe('normalizeIp', () => {
  it('strips an IPv4 port and IPv4-mapped IPv6 prefix', () => {
    expect(normalizeIp('203.0.113.7:5000')).toBe('203.0.113.7')
    expect(normalizeIp('::ffff:203.0.113.7')).toBe('203.0.113.7')
  })
  it('rejects non-IP strings and overlong values', () => {
    expect(normalizeIp('')).toBeNull()
    expect(normalizeIp('abc.def')).toBeNull()
    expect(normalizeIp('1'.repeat(100))).toBeNull()
  })
})

describe('ipBucketKey', () => {
  it('builds a per-IP key for a known IP', () => {
    expect(ipBucketKey('guest-order', '203.0.113.7')).toBe('guest-order:203.0.113.7')
  })
  it('returns null for an unknown IP so callers never share one global bucket', () => {
    expect(ipBucketKey('guest-order', UNKNOWN_IP)).toBeNull()
    expect(ipBucketKey('guest-order', '')).toBeNull()
  })
})
