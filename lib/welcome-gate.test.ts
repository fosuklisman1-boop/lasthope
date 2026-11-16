import { describe, it, expect } from 'vitest'
import { decideWelcome, isRecentSignup, normalizeSignupEmail, WELCOME_WINDOW_MS } from './welcome-gate'

const now = new Date('2026-11-16T12:00:00Z')
const minsAgo = (m: number) => new Date(now.getTime() - m * 60_000).toISOString()
const user = (createdAt: string | null) => ({ id: 'u1', created_at: createdAt })

describe('normalizeSignupEmail', () => {
  it('trims and lower-cases a valid email', () => {
    expect(normalizeSignupEmail('  Ama@Example.COM ')).toBe('ama@example.com')
  })
  it('rejects non-strings, garbage, PostgREST filter syntax and overlong input', () => {
    expect(normalizeSignupEmail(undefined)).toBeNull()
    expect(normalizeSignupEmail(42)).toBeNull()
    expect(normalizeSignupEmail('not-an-email')).toBeNull()
    expect(normalizeSignupEmail('a@b.c,role.eq.admin')).toBeNull()
    expect(normalizeSignupEmail('x'.repeat(250) + '@e.com')).toBeNull()
  })
})

describe('isRecentSignup', () => {
  it('accepts a row created within the last 15 minutes', () => {
    expect(WELCOME_WINDOW_MS).toBe(15 * 60_000)
    expect(isRecentSignup(minsAgo(0), now)).toBe(true)
    expect(isRecentSignup(minsAgo(14.9), now)).toBe(true)
  })
  it('rejects older rows, missing/invalid timestamps and far-future timestamps', () => {
    expect(isRecentSignup(minsAgo(15.1), now)).toBe(false)
    expect(isRecentSignup(minsAgo(60 * 24), now)).toBe(false)
    expect(isRecentSignup(null, now)).toBe(false)
    expect(isRecentSignup('garbage', now)).toBe(false)
    expect(isRecentSignup(minsAgo(-10), now)).toBe(false)
  })
  it('tolerates a little clock skew', () => {
    expect(isRecentSignup(minsAgo(-0.5), now)).toBe(true)
  })
})

describe('decideWelcome', () => {
  it('unknown email -> no send (caller still answers generically)', () => {
    expect(decideWelcome({ user: null, now, firstSend: true })).toEqual({ send: false, reason: 'unknown_user' })
  })
  it('recent signup, first time -> send', () => {
    expect(decideWelcome({ user: user(minsAgo(1)), now, firstSend: true })).toEqual({ send: true, reason: 'ok' })
  })
  it('recent signup but already sent -> no send (once only)', () => {
    expect(decideWelcome({ user: user(minsAgo(1)), now, firstSend: false })).toEqual({ send: false, reason: 'already_sent' })
  })
  it('old account -> no send, even if never sent', () => {
    expect(decideWelcome({ user: user(minsAgo(16)), now, firstSend: true })).toEqual({ send: false, reason: 'not_recent' })
  })
})
