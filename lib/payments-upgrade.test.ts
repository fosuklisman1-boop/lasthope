import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeDb } from './__tests__/fake-db'

const h = vi.hoisted(() => ({ sb: null as any }))

vi.mock('./supabase', () => ({ createServerClient: () => h.sb }))
vi.mock('./email-service', () => ({ sendWalletTopupSuccessEmail: vi.fn(async () => ({})) }))
vi.mock('./sms-service', () => ({
  sendWalletTopupSuccessSMS: vi.fn(async () => ({})),
  sendRoleUpgradeSuccessSMS: vi.fn(async () => ({})),
}))

import { processCompletedUpgradePayment } from './payments'
import { getPaymentState } from './pay/status'

function setup() {
  let failUserUpdate = true
  let failRolesRead = false
  let roleUpdates = 0
  const db = fakeDb({
    wallet_payments: [{
      id: 'pay1', reference: 'upgrade_1', user_id: 'u1', wallet_id: 'w1', amount: 50, fee: 1, total_amount: 51,
      status: 'pending', metadata: { target_role: 'agent', channel: 'momo_charge' },
    }],
    users: [{ id: 'u1', role: 'user', status: 'active', email: 'a@b.c', first_name: 'A', phone_number: null }],
  }, undefined, (table, patch) => {
    if (table !== 'users' || !('role' in patch)) return null
    if (failUserUpdate) return { code: 'XX000', message: 'users update failed' }
    roleUpdates++
    return null
  }, (table) => (table === 'roles' && failRolesRead ? { code: '08006', message: 'connection failure' } : null))
  h.sb = db.sb
  return {
    ...db,
    heal: () => { failUserUpdate = false },
    roleUpdates: () => roleUpdates,
    breakRoles: (v: boolean) => { failRolesRead = v },
  }
}

const verifyOk = async () => ({ state: 'success' as const, amountKobo: 5100, data: {} })

describe('processCompletedUpgradePayment: flag-before-effect', () => {
  beforeEach(() => { h.sb = null })

  it('users update failure reverts the row to pending and reports failure', async () => {
    const db = setup()
    const r = await processCompletedUpgradePayment('upgrade_1', { amount: 5100 })
    expect(r).toMatchObject({ success: false, error: 'Failed to update user role' })
    expect(db.tables.wallet_payments[0].status).toBe('pending')
    expect(db.tables.users[0].role).toBe('user')
  })

  it('/status never reports success while the role is ungranted; a later retry grants it once', async () => {
    const db = setup()
    const caller = { userId: 'u1' }
    expect((await getPaymentState(db.sb, 'upgrade_1', caller, { verify: verifyOk })).state).toBe('pending')
    // Second poll: before the fix the row stayed 'completed' -> alreadyProcessed -> 'success'.
    expect((await getPaymentState(db.sb, 'upgrade_1', caller, { verify: verifyOk })).state).toBe('pending')
    expect(db.tables.users[0].role).toBe('user')

    db.heal()
    expect((await getPaymentState(db.sb, 'upgrade_1', caller, { verify: verifyOk })).state).toBe('success')
    expect(db.tables.users[0].role).toBe('agent')
    expect(db.tables.wallet_payments[0].status).toBe('completed')
    expect((await getPaymentState(db.sb, 'upgrade_1', caller, { verify: verifyOk })).state).toBe('success')
    expect(db.roleUpdates()).toBe(1)
  })

  it('late completion of an older, lower upgrade completes the row but never downgrades', async () => {
    const db = setup()
    db.heal()
    db.tables.users[0].role = 'dealer'
    expect(await processCompletedUpgradePayment('upgrade_1', { amount: 5100 })).toMatchObject({ success: true, roleChangeSkipped: true })
    expect(db.tables.wallet_payments[0].status).toBe('completed')
    expect(db.tables.users[0].role).toBe('dealer')
    expect(db.roleUpdates()).toBe(0)
    const note = db.inserts.find(i => i.table === 'notifications')
    expect(note?.row.message).toMatch(/already/i)
    // replay is still idempotent
    expect(await processCompletedUpgradePayment('upgrade_1', { amount: 5100 })).toMatchObject({ success: true, alreadyProcessed: true })
  })

  it('never lowers an admin', async () => {
    const db = setup()
    db.heal()
    db.tables.users[0].role = 'admin'
    expect(await processCompletedUpgradePayment('upgrade_1', { amount: 5100 })).toMatchObject({ success: true, roleChangeSkipped: true })
    expect(db.tables.users[0].role).toBe('admin')
    expect(db.tables.wallet_payments[0].status).toBe('completed')
  })

  it('a custom current role with no rank info is left untouched', async () => {
    const db = setup()
    db.heal()
    db.tables.users[0].role = 'vip-partner'
    expect(await processCompletedUpgradePayment('upgrade_1', { amount: 5100 })).toMatchObject({ success: true, roleChangeSkipped: true })
    expect(db.tables.users[0].role).toBe('vip-partner')
  })

  it('a custom current role ranked below the target is upgraded (roles.rank)', async () => {
    const db = setup()
    db.heal()
    db.tables.users[0].role = 'starter'
    db.tables.roles = [{ slug: 'starter', rank: 50 }, { slug: 'agent', rank: 6 }]
    expect(await processCompletedUpgradePayment('upgrade_1', { amount: 5100 })).toEqual({ success: true })
    expect(db.tables.users[0].role).toBe('agent')
  })

  it('happy path grants the role once and completes the row', async () => {
    const db = setup()
    db.heal()
    expect(await processCompletedUpgradePayment('upgrade_1', { amount: 5100 })).toEqual({ success: true })
    expect(await processCompletedUpgradePayment('upgrade_1', { amount: 5100 })).toMatchObject({ success: true, alreadyProcessed: true })
    expect(db.roleUpdates()).toBe(1)
  })
})

describe('processCompletedUpgradePayment: skip handling (wave 2)', () => {
  beforeEach(() => { h.sb = null })

  it('I5: a roles lookup error reverts the row to pending and fails, so a retry re-evaluates', async () => {
    const db = setup()
    db.heal()
    db.tables.users[0].role = 'starter' // custom role -> ranks are needed
    db.tables.roles = [{ slug: 'starter', rank: 50 }, { slug: 'agent', rank: 6 }]
    db.breakRoles(true)
    const r = await processCompletedUpgradePayment('upgrade_1', { amount: 5100 })
    expect(r).toMatchObject({ success: false })
    expect(db.tables.wallet_payments[0].status).toBe('pending')
    expect(db.tables.users[0].role).toBe('starter')

    db.breakRoles(false)
    expect(await processCompletedUpgradePayment('upgrade_1', { amount: 5100 })).toEqual({ success: true })
    expect(db.tables.users[0].role).toBe('agent')
  })

  it('M5: the notice wording depends on the reason (unknown order is not "already has")', async () => {
    const db = setup()
    db.heal()
    db.tables.users[0].role = 'vip-partner'
    await processCompletedUpgradePayment('upgrade_1', { amount: 5100 })
    const note = db.inserts.find(i => i.table === 'notifications')
    expect(note?.row.message).toMatch(/could not confirm/i)
    expect(note?.row.message).not.toMatch(/already has/i)
  })

  it('I4: a skip raises an admin alert (no PII) and marks the payment metadata', async () => {
    const db = setup()
    db.heal()
    db.tables.users[0].role = 'dealer'
    await processCompletedUpgradePayment('upgrade_1', { amount: 5100 })
    const alert = db.inserts.find(i => i.table === 'admin_alerts')
    expect(alert?.row).toMatchObject({ kind: 'upgrade_role_skipped', severity: 'high', dedupe_key: 'event:upgrade-skip:pay1' })
    expect(alert?.row.body).not.toContain('a@b.c')
    expect(db.tables.wallet_payments[0].metadata.role_change).toMatchObject({ skipped: true, reason: 'current_outranks_target' })
  })

  it('I4: /status reports a message-bearing success with roleUnchanged, also on replay', async () => {
    const db = setup()
    db.heal()
    db.tables.users[0].role = 'dealer'
    const caller = { userId: 'u1' }
    const first = await getPaymentState(db.sb, 'upgrade_1', caller, { verify: verifyOk })
    expect(first).toMatchObject({ state: 'success', roleUnchanged: true })
    expect(first.message).toMatch(/left unchanged/i)
    const again = await getPaymentState(db.sb, 'upgrade_1', caller, { verify: verifyOk })
    expect(again).toMatchObject({ state: 'success', roleUnchanged: true })
  })

  it('a normal grant still reports a plain success (no roleUnchanged)', async () => {
    const db = setup()
    db.heal()
    const r = await getPaymentState(db.sb, 'upgrade_1', { userId: 'u1' }, { verify: verifyOk })
    expect(r).toEqual({ state: 'success' })
  })
})
