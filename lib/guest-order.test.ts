import { describe, it, expect } from 'vitest'
import { guestOrderRateLimits, normalizeOrderReference, parseTrackInput, toPublicGuestOrder, toTrackedGuestOrder } from './guest-order'
import { generateReferenceCode } from './utils'

describe('normalizeOrderReference', () => {
  it('accepts references produced by generateReferenceCode, with or without GST-', () => {
    for (let i = 0; i < 50; i++) {
      const ref = generateReferenceCode()
      expect(normalizeOrderReference(ref)).toBe(ref)
      expect(normalizeOrderReference(`GST-${ref}`)).toBe(`GST-${ref}`)
    }
  })

  it('accepts a known literal and is case-insensitive / trims', () => {
    expect(normalizeOrderReference('GST-LASTHOPE-MHX1A2B3-K9Z8Y7')).toBe('GST-LASTHOPE-MHX1A2B3-K9Z8Y7')
    expect(normalizeOrderReference('  gst-lasthope-mhx1a2b3-k9z8y7 ')).toBe('GST-LASTHOPE-MHX1A2B3-K9Z8Y7')
  })

  it('rejects PostgREST filter injection and anything off-format', () => {
    const bad = [
      'x,user_id.not.is.null',
      'GST-LASTHOPE-ABC-123),or(user_id.not.is.null',
      'GST-LASTHOPE-ABC-123,reference.neq.0',
      '*', '', '   ', 'LASTHOPE', 'GST-', 'WAL-LASTHOPE-ABC-123', 'DBY-LASTHOPE-ABC-123',
      'upgrade_LASTHOPE-ABC-123', 'GST-LASTHOPE-ABC', 'GST-LASTHOPE-ABC-123-456',
      'GST-LASTHOPE-' + 'A'.repeat(40) + '-B',
      'GST-LASTHOPE-ABC-12%',
    ]
    for (const b of bad) expect(normalizeOrderReference(b)).toBeNull()
    expect(normalizeOrderReference(undefined)).toBeNull()
    expect(normalizeOrderReference(123 as any)).toBeNull()
  })
})

describe('parseTrackInput', () => {
  it('a Ghana phone (local or international) yields both stored formats', () => {
    expect(parseTrackInput('024 123 4567')).toEqual({ kind: 'phone', phones: ['0241234567', '+233241234567'] })
    expect(parseTrackInput('+233241234567')).toEqual({ kind: 'phone', phones: ['0241234567', '+233241234567'] })
  })
  it('a valid reference yields a reference lookup', () => {
    expect(parseTrackInput('gst-lasthope-abc-123')).toEqual({ kind: 'reference', reference: 'GST-LASTHOPE-ABC-123' })
  })
  it('anything else is rejected', () => {
    expect(parseTrackInput('hello')).toBeNull()
    expect(parseTrackInput('')).toBeNull()
    expect(parseTrackInput(null)).toBeNull()
    expect(parseTrackInput('a,b.eq.c')).toBeNull()
  })
})

const row = {
  id: 'uuid-1', user_id: null, shop_id: 'shop-uuid', package_id: 'pkg-uuid',
  reference: 'GST-LASTHOPE-ABC-123', reference_code: 'GST-LASTHOPE-ABC-123',
  network: 'MTN', size: '5GB', price: 25, amount: 25, status: 'pending', payment_status: 'paid',
  phone_number: '+233241234567', customer_phone: '+233241234567', email: 'buyer@example.com',
  payment_metadata: { provider_data: { authorization: { last4: '1234' } } },
  created_at: '2026-11-16T10:00:00Z', shops: { name: 'Ama Data', logo_url: 'x' },
}

describe('toPublicGuestOrder', () => {
  it('returns only what the order-status pages render, with the phone masked', () => {
    expect(toPublicGuestOrder(row)).toEqual({
      reference: 'GST-LASTHOPE-ABC-123',
      network: 'MTN',
      size: '5GB',
      amount: 25,
      status: 'pending',
      payment_status: 'paid',
      phone_number: '024••••567',
      created_at: '2026-11-16T10:00:00Z',
      shop_name: 'Ama Data',
    })
  })
  it('never leaks email, metadata or internal ids', () => {
    const json = JSON.stringify(toPublicGuestOrder(row))
    for (const s of ['buyer@example.com', 'provider_data', 'last4', 'uuid-1', 'shop-uuid', 'pkg-uuid', '1234567']) {
      expect(json).not.toContain(s)
    }
  })
  it('falls back sensibly', () => {
    const o = toPublicGuestOrder({ ...row, reference: null, price: null, phone_number: null, customer_phone: '0201112223', shops: null })
    expect(o.reference).toBe('GST-LASTHOPE-ABC-123')
    expect(o.amount).toBe(25)
    expect(o.phone_number).toBe('020••••223')
    expect(o.shop_name).toBe('LASTHOPE Store')
  })
})

describe('toTrackedGuestOrder', () => {
  it('returns the tracker minimum: status, network, size, created date, masked phone', () => {
    expect(toTrackedGuestOrder(row)).toEqual({
      status: 'pending', network: 'MTN', size: '5GB', created_at: '2026-11-16T10:00:00Z', phone_number: '024••••567',
    })
  })
})

describe('guestOrderRateLimits', () => {
  it('per-IP (120/min) plus per-reference buckets for a known IP', () => {
    expect(guestOrderRateLimits({ ip: '203.0.113.7', reference: 'GST-LASTHOPE-A-1' })).toEqual([
      { key: 'guest-order:203.0.113.7', max: 120, windowSeconds: 60 },
      { key: 'guest-order-ref:GST-LASTHOPE-A-1', max: 60, windowSeconds: 60 },
    ])
  })
  it('unknown IP: only the per-reference bucket (never a shared global bucket)', () => {
    expect(guestOrderRateLimits({ ip: 'unknown', reference: 'GST-LASTHOPE-A-1' })).toEqual([
      { key: 'guest-order-ref:GST-LASTHOPE-A-1', max: 60, windowSeconds: 60 },
    ])
  })
  it('malformed reference: only the IP bucket (so probes still count)', () => {
    expect(guestOrderRateLimits({ ip: '203.0.113.7', reference: null })).toEqual([
      { key: 'guest-order:203.0.113.7', max: 120, windowSeconds: 60 },
    ])
  })
})
