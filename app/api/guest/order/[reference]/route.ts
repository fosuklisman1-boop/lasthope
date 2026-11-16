import { NextRequest, NextResponse } from 'next/server'
import { createServerClient } from '@/lib/supabase'
import { checkRateLimit, getTrustedClientIp } from '@/lib/rate-limit'
import { guestOrderRateLimits, normalizeOrderReference, PUBLIC_GUEST_ORDER_COLUMNS, toPublicGuestOrder } from '@/lib/guest-order'
import { UNKNOWN_IP } from '@/lib/client-ip'

export const dynamic = 'force-dynamic'

const notFound = () => NextResponse.json({ error: 'Order not found' }, { status: 404 })

/**
 * Public guest-order status (used by /s/order/[reference] and
 * /guest/order-status/[reference]). Unauthenticated, so: rate-limited by
 * trusted IP, strict reference format, guest rows only (user_id IS NULL),
 * minimal fields, masked phone. Unknown and malformed references get the same 404.
 */
export async function GET(
    request: NextRequest,
    { params }: { params: Promise<{ reference: string }> }
) {
    try {
        const { reference: rawReference } = await params
        const reference = normalizeOrderReference(rawReference)

        // Rate limits run before the lookup (malformed probes count against the IP).
        const ip = getTrustedClientIp(request)
        if (ip === UNKNOWN_IP) console.error('[guest/order] no trusted client IP; per-IP limit skipped')
        for (const bucket of guestOrderRateLimits({ ip, reference })) {
            const rl = await checkRateLimit(bucket.key, bucket.max, bucket.windowSeconds)
            if (!rl.allowed) {
                return NextResponse.json(
                    { error: 'Too many requests. Please try again shortly.' },
                    { status: 429, headers: { 'Retry-After': String(rl.retryAfterSeconds) } }
                )
            }
        }

        if (!reference) return notFound()

        const supabase = createServerClient() as any
        // Two parameterized lookups instead of interpolating input into .or().
        let { data: order } = await supabase
            .from('orders').select(PUBLIC_GUEST_ORDER_COLUMNS)
            .eq('reference', reference).is('user_id', null)
            .limit(1).maybeSingle()
        if (!order) {
            ;({ data: order } = await supabase
                .from('orders').select(PUBLIC_GUEST_ORDER_COLUMNS)
                .eq('reference_code', reference).is('user_id', null)
                .limit(1).maybeSingle())
        }
        if (!order) return notFound()

        return NextResponse.json({ order: toPublicGuestOrder(order) })
    } catch (error: any) {
        console.error('[guest/order] error:', error?.message)
        return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
    }
}
