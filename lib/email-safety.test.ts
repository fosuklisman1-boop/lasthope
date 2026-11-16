import { describe, it, expect } from 'vitest'
import { escapeHtml, sanitizeSubject, clampName, recipientName, MAX_NAME_LENGTH } from './email-safety'

describe('escapeHtml', () => {
  it('escapes <, >, &, double and single quotes', () => {
    expect(escapeHtml(`<b onmouseover="x">Tom & 'Jerry'</b>`))
      .toBe('&lt;b onmouseover=&quot;x&quot;&gt;Tom &amp; &#39;Jerry&#39;&lt;/b&gt;')
  })
  it('neutralises an injected link/script: it renders as text', () => {
    const out = escapeHtml('<a href="https://evil.example">Claim prize</a><script>alert(1)</script>')
    expect(out).not.toContain('<a')
    expect(out).not.toContain('<script')
    expect(out).toContain('&lt;script&gt;')
  })
  it('leaves a javascript: URL in text as plain text (no markup is created)', () => {
    expect(escapeHtml('javascript:alert(1)')).toBe('javascript:alert(1)')
  })
  it('handles null/undefined/numbers and does not double-escape intent', () => {
    expect(escapeHtml(null)).toBe('')
    expect(escapeHtml(undefined)).toBe('')
    expect(escapeHtml(42)).toBe('42')
    expect(escapeHtml('&amp;')).toBe('&amp;amp;')
  })
})

describe('sanitizeSubject', () => {
  it('strips CR/LF (header injection) and collapses whitespace', () => {
    expect(sanitizeSubject('Hello\r\nBcc: victim@example.com')).toBe('Hello Bcc: victim@example.com')
    expect(sanitizeSubject('  a\n\n\tb  ')).toBe('a b')
  })
  it('removes other control characters and caps the length', () => {
    expect(sanitizeSubject('a\u0000b\u0007c')).toBe('abc')
    expect(sanitizeSubject('x'.repeat(500)).length).toBe(200)
  })
})

describe('clampName', () => {
  it('trims, strips control chars/newlines and caps at MAX_NAME_LENGTH', () => {
    expect(MAX_NAME_LENGTH).toBe(60)
    expect(clampName('  Ama \n Mensah ')).toBe('Ama Mensah')
    expect(clampName('y'.repeat(200))).toHaveLength(60)
  })
  it('uses the fallback for empty / non-string input', () => {
    expect(clampName('', 'Customer')).toBe('Customer')
    expect(clampName(undefined, 'Customer')).toBe('Customer')
    expect(clampName('   ')).toBe('')
  })
})

describe('recipientName', () => {
  it('clamps and strips CR/LF from the display name', () => {
    expect(recipientName('Ama\r\nBcc: x@y.z', 'a@b.c')).toBe('Ama Bcc: x@y.z')
    expect(recipientName('n'.repeat(300), 'a@b.c')).toHaveLength(60)
  })
  it('falls back to the address when the name is empty or missing', () => {
    expect(recipientName(undefined, 'a@b.c')).toBe('a@b.c')
    expect(recipientName('  \n ', 'a@b.c')).toBe('a@b.c')
  })
})
