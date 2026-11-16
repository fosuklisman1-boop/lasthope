/**
 * Trusted client-IP resolution for IP-keyed rate limits (pure, no I/O).
 *
 * Precedence (Vercel):
 *   1. x-vercel-forwarded-for  - set by the Vercel edge, not client-controllable
 *   2. x-real-ip               - set by the platform proxy
 *   3. RIGHT-most x-forwarded-for entry - the hop appended by the last proxy
 *      we sit behind. The LEFT-most entry is whatever the client sent and is
 *      never used (rotating it would otherwise mint a fresh rate-limit bucket).
 *   4. 'unknown'
 *
 * Values that do not look like an IP address are skipped, so a junk trusted
 * header falls through to the next source rather than becoming a bucket key.
 */

export const UNKNOWN_IP = 'unknown'

export interface HeaderGetter {
  get(name: string): string | null
}

const MAX_IP_LENGTH = 45 // longest textual IPv6 (incl. embedded IPv4)
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
const IPV6 = /^[0-9a-f:.]+$/

/** Normalize one header token to a bare, lower-cased IP, or null if it is not one. */
export function normalizeIp(raw: string): string | null {
  let v = (raw ?? '').trim().toLowerCase()
  if (!v) return null

  // [v6]:port or [v6]
  const bracketed = v.match(/^\[([^\]]+)\](?::\d+)?$/)
  if (bracketed) v = bracketed[1]

  // v4:port
  const v4port = v.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/)
  if (v4port) v = v4port[1]

  // IPv4-mapped IPv6 -> plain IPv4 (same client, same bucket)
  if (v.startsWith('::ffff:') && IPV4.test(v.slice(7))) v = v.slice(7)

  if (v.length === 0 || v.length > MAX_IP_LENGTH) return null

  const m4 = v.match(IPV4)
  if (m4) return m4.slice(1).every((o) => Number(o) <= 255) ? v : null

  if (v.includes(':') && IPV6.test(v)) return v
  return null
}

// Only ONE entry per header is considered: for x-forwarded-for, falling back to
// an earlier (more left) hop would hand control back to the client.
function firstValid(value: string | null, pick: 'first' | 'last'): string | null {
  if (!value) return null
  const parts = value.split(',').map((p) => p.trim()).filter(Boolean)
  const entry = pick === 'last' ? parts[parts.length - 1] : parts[0]
  return entry ? normalizeIp(entry) : null
}

export function clientIpFromHeaders(headers: HeaderGetter): string {
  return (
    firstValid(headers.get('x-vercel-forwarded-for'), 'first') ??
    firstValid(headers.get('x-real-ip'), 'first') ??
    firstValid(headers.get('x-forwarded-for'), 'last') ??
    UNKNOWN_IP
  )
}

/**
 * Key for an IP-scoped rate-limit bucket, or null when the IP is unknown.
 * Callers skip the IP bucket on null: keying everyone as 'unknown' would put
 * all such requests in one global bucket, which one abuser could exhaust for
 * everybody. (On Vercel the platform headers are always set, so this only
 * happens on a misconfigured or local deployment.)
 */
export function ipBucketKey(prefix: string, ip: string): string | null {
  if (!ip || ip === UNKNOWN_IP) return null
  return `${prefix}:${ip}`
}
