import { describe, it, expect } from 'vitest'
import { decideUpgradeRoleChange, needsRoleRanks, rankMap, canPurchaseUpgrade, upgradeSkipMessage } from './upgrade-role'

const grant = (currentRole: string | null, targetRole: string, ranks?: Record<string, number>) =>
  decideUpgradeRoleChange({ currentRole, targetRole, ranks }).grant

describe('decideUpgradeRoleChange', () => {
  it('equal tier = idempotent grant', () => {
    expect(grant('agent', 'agent')).toBe(true)
    expect(grant('dealer', 'dealer')).toBe(true)
  })

  it('lower current tier = grant', () => {
    expect(grant('user', 'agent')).toBe(true)
    expect(grant('agent', 'dealer')).toBe(true)
    expect(grant('super-agent', 'premium-agent')).toBe(true)
  })

  it('higher current tier = skip (late completion of an older, cheaper upgrade)', () => {
    const d = decideUpgradeRoleChange({ currentRole: 'dealer', targetRole: 'agent' })
    expect(d.grant).toBe(false)
    expect(d.reason).toBe('current_outranks_target')
    expect(grant('premium-agent', 'super-agent')).toBe(false)
  })

  it('admin / sub-admin = skip, whatever the target', () => {
    expect(decideUpgradeRoleChange({ currentRole: 'admin', targetRole: 'dealer' })).toMatchObject({ grant: false, reason: 'current_is_admin' })
    expect(grant('sub-admin', 'agent')).toBe(false)
  })

  it('never grants admin / sub-admin / user through a payment', () => {
    expect(grant('user', 'admin')).toBe(false)
    expect(grant('agent', 'sub-admin')).toBe(false)
    expect(grant('agent', 'user')).toBe(false)
    expect(grant('agent', '')).toBe(false)
  })

  it('unknown current role: grant only for user (or missing role) -> known tier', () => {
    expect(grant('user', 'agent')).toBe(true)
    expect(grant(null, 'agent')).toBe(true)
    // A custom current role with no rank info is never overwritten.
    expect(grant('vip-partner', 'agent')).toBe(false)
    expect(grant('vip-partner', 'dealer')).toBe(false)
  })

  it('custom target from a plain customer cannot be a downgrade -> grant', () => {
    expect(grant('user', 'gold-reseller')).toBe(true)
  })

  it('custom roles elsewhere use roles.rank (lower = more senior), else skip', () => {
    const ranks = { 'agent': 6, 'dealer': 3, 'gold-reseller': 4, 'vip-partner': 2 }
    expect(grant('agent', 'gold-reseller', ranks)).toBe(true)
    expect(grant('dealer', 'gold-reseller', ranks)).toBe(false)
    expect(grant('vip-partner', 'dealer', ranks)).toBe(false)
    expect(grant('gold-reseller', 'dealer', ranks)).toBe(true)
    // equal rank but different role: not a clear upgrade -> skip
    expect(grant('agent', 'gold-reseller', { agent: 6, 'gold-reseller': 6 })).toBe(false)
    // missing rank on one side -> skip
    expect(grant('agent', 'gold-reseller', { agent: 6 })).toBe(false)
    expect(grant('agent', 'gold-reseller')).toBe(false)
  })
})

describe('needsRoleRanks', () => {
  it('is false when the built-in order decides', () => {
    expect(needsRoleRanks('user', 'agent')).toBe(false)
    expect(needsRoleRanks('dealer', 'agent')).toBe(false)
    expect(needsRoleRanks('admin', 'gold')).toBe(false)
    expect(needsRoleRanks('agent', 'agent')).toBe(false)
    expect(needsRoleRanks('user', 'gold')).toBe(false)
  })
  it('is true when a custom role is involved and order is unknown', () => {
    expect(needsRoleRanks('agent', 'gold')).toBe(true)
    expect(needsRoleRanks('gold', 'agent')).toBe(true)
  })
})

describe('rankMap', () => {
  it('builds slug -> rank from roles rows, skipping rows without a numeric rank', () => {
    expect(rankMap([{ slug: 'agent', rank: 6 }, { slug: 'gold', rank: 4 }, { slug: 'x', rank: null }, { slug: '', rank: 1 }]))
      .toEqual({ agent: 6, gold: 4 })
    expect(rankMap(null)).toEqual({})
  })
})

describe('canPurchaseUpgrade (sale-time check, mirrors completion)', () => {
  const ranks = { agent: 6, 'super-agent': 5, dealer: 3, gold: 4, starter: 100 }
  it('allows genuine upgrades', () => {
    expect(canPurchaseUpgrade('user', 'agent', ranks)).toBe(true)
    expect(canPurchaseUpgrade('agent', 'dealer', ranks)).toBe(true)
    expect(canPurchaseUpgrade('agent', 'gold', ranks)).toBe(true)
    expect(canPurchaseUpgrade('user', 'starter', ranks)).toBe(true)
  })
  it('refuses the same role (nothing to grant) and anything completion would skip', () => {
    expect(canPurchaseUpgrade('agent', 'agent', ranks)).toBe(false)
    expect(canPurchaseUpgrade('dealer', 'agent', ranks)).toBe(false)
    expect(canPurchaseUpgrade('agent', 'starter', ranks)).toBe(false) // default rank 100 = junior
    expect(canPurchaseUpgrade('dealer', 'gold', ranks)).toBe(false)
    expect(canPurchaseUpgrade('admin', 'dealer', ranks)).toBe(false)
    expect(canPurchaseUpgrade('agent', 'gold', {})).toBe(false)
  })
})

describe('upgradeSkipMessage', () => {
  it('has reason-specific wording', () => {
    expect(upgradeSkipMessage('current_outranks_target', 'Agent', 'Dealer')).toMatch(/already.*Dealer/i)
    expect(upgradeSkipMessage('current_is_admin', 'Agent', 'Admin')).toMatch(/administrator/i)
    expect(upgradeSkipMessage('unknown_order', 'Gold', 'Starter')).toMatch(/could not confirm/i)
    expect(upgradeSkipMessage('invalid_target', 'Admin', 'User')).toMatch(/cannot be granted/i)
    for (const r of ['current_outranks_target', 'current_is_admin', 'unknown_order', 'invalid_target'] as const) {
      expect(upgradeSkipMessage(r, 'A', 'B')).toMatch(/support/i)
    }
  })
})
