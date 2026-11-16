/**
 * Pure helpers for building transactional emails from user-controlled values
 * (names, emails, phones, complaint text: signup metadata reaches `users`
 * through the DB trigger unchanged).
 */

export const MAX_NAME_LENGTH = 60
const MAX_SUBJECT_LENGTH = 200
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

/** Escape a value for HTML text or a quoted attribute. null/undefined become ''. */
export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return ''
  return String(value).replace(/[&<>"']/g, (c) => HTML_ESCAPES[c])
}

/** One-line subject: no CR/LF (header injection) or control chars, collapsed whitespace, capped. */
export function sanitizeSubject(subject: unknown): string {
  return String(subject ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(CONTROL_CHARS, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_SUBJECT_LENGTH)
}

/** A display name: single line, no control chars, at most MAX_NAME_LENGTH chars. */
export function clampName(name: unknown, fallback = ''): string {
  if (typeof name !== 'string') return fallback
  const v = name.replace(/[\r\n\t]+/g, ' ').replace(CONTROL_CHARS, '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH).trim()
  return v || fallback
}

/** Recipient display name for the email envelope: clamped, single line, falls back to the address. */
export function recipientName(toName: unknown, to: string): string {
  return clampName(toName) || to
}
