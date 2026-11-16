/**
 * Pure decision logic for POST /api/emails/welcome.
 *
 * The route is called anonymously right after signup, so it must not become a
 * free email/SMS/admin-alert cannon. It only acts for a `users` row that
 * (a) exists, (b) was created within WELCOME_WINDOW_MS, and (c) has not been
 * welcomed before (once-only bucket in the caller). Name and phone always come
 * from the DB row, never from the request body.
 */

export const WELCOME_WINDOW_MS = 15 * 60_000
const CLOCK_SKEW_MS = 60_000
const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/
const MAX_EMAIL_LENGTH = 254

/** Lower-cased, trimmed email, or null when it is not a plausible address. */
export function normalizeSignupEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim().toLowerCase()
  if (!v || v.length > MAX_EMAIL_LENGTH || !EMAIL_RE.test(v)) return null
  return v
}

export function isRecentSignup(createdAt: string | null | undefined, now: Date): boolean {
  if (!createdAt) return false
  const t = Date.parse(createdAt)
  if (!Number.isFinite(t)) return false
  const age = now.getTime() - t
  return age >= -CLOCK_SKEW_MS && age <= WELCOME_WINDOW_MS
}

export type WelcomeDecision =
  | { send: true; reason: 'ok' }
  | { send: false; reason: 'unknown_user' | 'not_recent' | 'already_sent' }

export function decideWelcome(input: {
  user: { id: string; created_at: string | null } | null
  now: Date
  /** true only when the once-per-user slot was free (and has now been taken). */
  firstSend: boolean
}): WelcomeDecision {
  if (!input.user) return { send: false, reason: 'unknown_user' }
  if (!isRecentSignup(input.user.created_at, input.now)) return { send: false, reason: 'not_recent' }
  if (!input.firstSend) return { send: false, reason: 'already_sent' }
  return { send: true, reason: 'ok' }
}
