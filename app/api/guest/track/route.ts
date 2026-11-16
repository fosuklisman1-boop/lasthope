import { NextRequest, NextResponse } from 'next/server'
import { createServerClient } from '@/lib/supabase'
import { checkRateLimit, getTrustedClientIp } from '@/lib/rate-limit'
import { ipBucketKey } from '@/lib/client-ip'
import { parseTrackInput, PUBLIC_GUEST_ORDER_COLUMNS, toTrackedGuestOrder } from '@/lib/guest-order'

export const dynamic = 'force-dynamic'

const notFound = () => NextResponse.json({ error: 'Order not found' }, { status: 404 })

/**
 * Guest order tracker (app/guest/purchase "Track Order" tab). POST so the
 * phone number stays out of URLs and access logs. Accepts a guest order
 * reference or a Ghana phone number (latest guest order for that number).
 * Returns only status, network, size, created date and the masked phone.
 */
export async function POST(request: NextRequest) {
    try {
        const ipKey = ipBucketKey('guest-track', getTrustedClientIp(request))
        if (!ipKey) console.error('[guest/track] no trusted client IP; per-IP limit skipped')
        const rl = ipKey ? await checkRateLimit(ipKey, 10, 600) : { allowed: true, retryAfterSeconds: 0 }
        if (!rl.allowed) {
            return NextResponse.json(
                { error: 'Too many lookups. Please try again later.' },
                { status: 429, headers: { 'Retry-After': String(rl.retryAfterSeconds) } }
            )
        }

        let body: any = null
        try { body = await request.json() } catch { return notFound() }
        const input = parseTrackInput(body?.query)
        if (!input) return notFound()

        const supabase = createServerClient() as any
        let order: any = null
        if (input.kind === 'phone') {
            const { data } = await supabase
                .from('orders').select(PUBLIC_GUEST_ORDER_COLUMNS)
                .in('phone_number', input.phones).is('user_id', null)
                .order('created_at', { ascending: false })
                .limit(1)
            order = Array.isArray(data) ? data[0] : null
        } else {
            for (const column of ['reference_code', 'reference']) {
                const { data } = await supabase
                    .from('orders').select(PUBLIC_GUEST_ORDER_COLUMNS)
                    .eq(column, input.reference).is('user_id', null)
                    .limit(1).maybeSingle()
                if (data) { order = data; break }
            }
        }
        if (!order) return notFound()

        return NextResponse.json({ order: toTrackedGuestOrder(order) })
    } catch (error: any) {
        console.error('[guest/track] error:', error?.message)
        return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
    }
}
