import { RESELLER_TIERS } from './roles'

/**
 * Should completing a paid upgrade actually write `users.role`?
 *
 * A late completion of an OLDER pending upgrade (e.g. the sweep finishing a
 * stale `agent` payment after the user already bought `dealer`, or was made
 * an admin) must never lower the user's role. The payment row is still
 * completed by the caller; only the role write is skipped.
 *
 * Rules (conservative: when in doubt, do not touch the role):
 *  - target must be a purchasable role (never admin / sub-admin / user).
 *  - current === target          -> grant (idempotent re-grant).
 *  - current is admin/sub-admin  -> skip.
 *  - current is user / missing   -> grant (nothing below a customer to lose).
 *  - both built-in reseller tiers -> grant only if target outranks current
 *    in RESELLER_TIERS order.
 *  - any custom role otherwise   -> compare `roles.rank` (lower = more senior,
 *    see migrations/20261021_roles_and_price_tables.sql); grant only if the
 *    target is strictly more senior; skip when either rank is unknown.
 */

export type UpgradeRoleDecision =
  | { grant: true; reason: 'same_role' | 'upgrade' }
  | { grant: false; reason: 'invalid_target' | 'current_is_admin' | 'current_outranks_target' | 'unknown_order' }

const ADMIN_ROLES = new Set(['admin', 'sub-admin'])
const NON_PURCHASABLE = new Set(['admin', 'sub-admin', 'user'])
const tierIndex = (r: string) => (RESELLER_TIERS as string[]).indexOf(r)
const isCustomerRole = (r: string | null | undefined) => !r || r === 'user'

/** True when the decision depends on roles.rank (caller should load ranks for both slugs). */
export function needsRoleRanks(currentRole: string | null | undefined, targetRole: string): boolean {
  if (!targetRole || NON_PURCHASABLE.has(targetRole)) return false
  if (currentRole === targetRole || isCustomerRole(currentRole) || ADMIN_ROLES.has(currentRole as string)) return false
  return tierIndex(currentRole as string) < 0 || tierIndex(targetRole) < 0
}

export function decideUpgradeRoleChange(input: {
  currentRole: string | null | undefined
  targetRole: string
  ranks?: Record<string, number | null | undefined>
}): UpgradeRoleDecision {
  const { currentRole, targetRole, ranks } = input

  if (!targetRole || NON_PURCHASABLE.has(targetRole)) return { grant: false, reason: 'invalid_target' }
  if (currentRole === targetRole) return { grant: true, reason: 'same_role' }
  if (currentRole && ADMIN_ROLES.has(currentRole)) return { grant: false, reason: 'current_is_admin' }
  if (isCustomerRole(currentRole)) return { grant: true, reason: 'upgrade' }

  const cur = tierIndex(currentRole as string)
  const tgt = tierIndex(targetRole)
  if (cur >= 0 && tgt >= 0) {
    return tgt > cur ? { grant: true, reason: 'upgrade' } : { grant: false, reason: 'current_outranks_target' }
  }

  const curRank = ranks?.[currentRole as string]
  const tgtRank = ranks?.[targetRole]
  if (typeof curRank !== 'number' || typeof tgtRank !== 'number') return { grant: false, reason: 'unknown_order' }
  return tgtRank < curRank ? { grant: true, reason: 'upgrade' } : { grant: false, reason: 'current_outranks_target' }
}
