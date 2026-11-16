/**
 * Pure helpers for the public guest-order endpoints
 * (GET /api/guest/order/[reference], POST /api/guest/track).
 *
 * Guest orders are looked up WITHOUT authentication, so:
 *  - input is validated against the exact reference format before any query
 *    (never interpolated into a PostgREST .or() filter);
 *  - responses carry only what the status pages render, with the phone
 *    masked, and never the email, payment_metadata or internal ids.
 */
import { normalizeGhanaPhone } from './phone'
import { maskMomoPhone } from './pay/phone-mask'
import { ipBucketKey } from './client-ip'

// generateReferenceCode() (lib/utils.ts) => `LASTHOPE-<Date.now() base36>-<up to
// 6 base36>`; guest/storefront orders prefix it with `GST-`. Keep in sync (the
// test round-trips generateReferenceCode()).
export const ORDER_REFERENCE_RE = /^(?:GST-)?LASTHOPE-[0-9A-Z]{1,12}-[0-9A-Z]{1,8}$/
const MAX_REFERENCE_LENGTH = 40

export function normalizeOrderReference(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim().toUpperCase()
  if (!v || v.length > MAX_REFERENCE_LENGTH) return null
  return ORDER_REFERENCE_RE.test(v) ? v : null
}

export type TrackInput =
  | { kind: 'reference'; reference: string }
  | { kind: 'phone'; phones: [string, string] } // [local 0XXXXXXXXX, +233XXXXXXXXX]: both stored formats

export function parseTrackInput(raw: unknown): TrackInput | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim()
  if (!v || v.length > 64) return null
  if (/^[\d\s+\-()]+$/.test(v)) {
    const intl = normalizeGhanaPhone(v)
    return intl ? { kind: 'phone', phones: ['0' + intl.slice(4), intl] } : null
  }
  const reference = normalizeOrderReference(v)
  return reference ? { kind: 'reference', reference } : null
}

/** Columns the public routes select (never `*`, never email / payment_metadata). */
export const PUBLIC_GUEST_ORDER_COLUMNS =
  'reference, reference_code, network, size, price, amount, status, payment_status, phone_number, customer_phone, created_at, shops ( name )'

export interface PublicGuestOrder {
  reference: string
  network: string | null
  size: string | null
  amount: number
  status: string | null
  payment_status: string | null
  phone_number: string
  created_at: string | null
  shop_name: string
}

const maskedPhone = (row: any) => maskMomoPhone(row?.customer_phone || row?.phone_number || '')

export function toPublicGuestOrder(row: any): PublicGuestOrder {
  return {
    reference: row.reference || row.reference_code || '',
    network: row.network ?? null,
    size: row.size ?? null,
    amount: Number(row.price || row.amount || 0),
    status: row.status ?? null,
    payment_status: row.payment_status ?? null,
    phone_number: maskedPhone(row),
    created_at: row.created_at ?? null,
    shop_name: row.shops?.name || 'LASTHOPE Store',
  }
}

export interface TrackedGuestOrder {
  status: string | null
  network: string | null
  size: string | null
  created_at: string | null
  phone_number: string
}

export function toTrackedGuestOrder(row: any): TrackedGuestOrder {
  return {
    status: row.status ?? null,
    network: row.network ?? null,
    size: row.size ?? null,
    created_at: row.created_at ?? null,
    phone_number: maskedPhone(row),
  }
}

export interface GuestRateBucket { key: string; max: number; windowSeconds: number }

/**
 * Buckets for GET /api/guest/order/[reference]. The status pages poll every
 * 10-15 s. Many guests can share one carrier-NAT IP, so the per-IP ceiling is
 * generous (120/min). A per-reference bucket bounds polling of a single order
 * no matter how many IPs are used. An unknown IP gets no IP bucket (never a
 * shared global one). A malformed reference only counts against the IP.
 */
export function guestOrderRateLimits(i: { ip: string; reference: string | null }): GuestRateBucket[] {
  const out: GuestRateBucket[] = []
  const ipKey = ipBucketKey('guest-order', i.ip)
  if (ipKey) out.push({ key: ipKey, max: 120, windowSeconds: 60 })
  if (i.reference) out.push({ key: `guest-order-ref:${i.reference.slice(0, MAX_REFERENCE_LENGTH)}`, max: 60, windowSeconds: 60 })
  return out
}
