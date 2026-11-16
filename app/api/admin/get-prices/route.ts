import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/require-admin'
import { RESELLER_TIERS } from '@/lib/roles'

export const dynamic = 'force-dynamic'

// Admin-only (used by app/admin/memberships). Middleware does not protect
// /api/*, so the auth+role handshake happens here.
export async function GET() {
  try {
    const auth = await requireAdmin()
    if (auth instanceof NextResponse) return auth

    const { data, error } = await (auth.supabase as any).from('roles').select('slug, upgrade_price').in('slug', RESELLER_TIERS)
    if (error) {
      console.error('[admin/get-prices] query failed:', error.message)
      return NextResponse.json({ error: 'Failed to load prices' }, { status: 500 })
    }
    const prices: Record<string, number> = {}
    for (const t of RESELLER_TIERS) {
      prices[t] = Number(data?.find((r: any) => r.slug === t)?.upgrade_price ?? 0)
    }
    return NextResponse.json({ prices })
  } catch (e: any) {
    console.error('[admin/get-prices] error:', e?.message)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
