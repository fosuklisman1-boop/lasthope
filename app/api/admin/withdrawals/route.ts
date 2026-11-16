import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/require-admin'
import { logAudit } from '@/lib/audit'
import { loadShopBalance } from '@/lib/shop-data'
import { withdrawalApproval, canTransitionWithdrawal } from '@/lib/shop-rules'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
    try {
        const auth = await requireAdmin()
        if (auth instanceof NextResponse) return auth
        const supabaseService = auth.supabase

        const { searchParams } = new URL(request.url)
        const status = searchParams.get('status')

        let query = supabaseService
            .from('withdrawals')
            .select('*')
            .order('created_at', { ascending: false })

        if (status) {
            query = query.eq('status', status)
        }

        const { data: withdrawals, error: wError } = await query

        if (wError) {
            console.error('[AdminWithdrawalsFetch] Error:', wError.code)
            return NextResponse.json({ error: 'Could not load withdrawals' }, { status: 500 })
        }

        // Manual join to avoid relationship cache issues
        if (withdrawals && withdrawals.length > 0) {
            const userIds = [...new Set(withdrawals.map((w: any) => w.user_id))]
            const { data: users } = await supabaseService
                .from('users')
                .select('id, first_name, last_name, email, phone_number')
                .in('id', userIds)
            
            const userMap = (users || []).reduce((acc: any, u: any) => {
                acc[u.id] = u
                return acc
            }, {})

            withdrawals.forEach((w: any) => {
                w.users = userMap[w.user_id] || null
            })
        }

        return NextResponse.json({ 
            withdrawals: withdrawals || [],
            technical_note: 'Manual data aggregation applied to bypass join errors'
        })
    } catch (error: any) {
        console.error('[AdminWithdrawalsFetch] Critical Error:', error?.code ?? 'unknown')
        return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
    }
}

export async function PATCH(request: NextRequest) {
    try {
        const auth = await requireAdmin()
        if (auth instanceof NextResponse) return auth
        const supabaseService = auth.supabase

        const body = await request.json()
        const { id, status, adminNotes } = body

        if (!id || !status) {
            return NextResponse.json({ error: 'ID and Status are required' }, { status: 400 })
        }

        if (!['approved', 'rejected'].includes(status)) {
            return NextResponse.json({ error: 'Invalid status' }, { status: 400 })
        }

        const { data: current, error: curErr } = await (supabaseService as any)
            .from('withdrawals').select('id, user_id, amount, status').eq('id', id).maybeSingle()
        if (curErr) {
            console.error('[AdminWithdrawals] load failed:', curErr.code)
            return NextResponse.json({ error: 'Could not load the withdrawal' }, { status: 500 })
        }
        if (!current) return NextResponse.json({ error: 'Withdrawal not found' }, { status: 404 })

        // A decision is final: only pending -> approved|rejected. Rejecting an
        // approved (paid-out) request would return the money to the balance.
        if (!canTransitionWithdrawal(current.status, status)) {
            return NextResponse.json({ error: 'This withdrawal is no longer pending.' }, { status: 409 })
        }

        // Approval re-checks the live shop balance: a request may have been
        // created before earnings were reversed, or slipped past the user route.
        if (status === 'approved') {
            const { data: shops } = await (supabaseService as any).from('shops').select('id').eq('user_id', current.user_id)
            const shopId = shops?.[0]?.id as string | undefined
            if (!shopId) return NextResponse.json({ error: 'This user has no shop, so the withdrawal cannot be approved.' }, { status: 400 })

            let balance
            try {
                balance = await loadShopBalance(supabaseService, shopId, current.user_id)
            } catch (e: any) {
                console.error('[AdminWithdrawals] balance check failed:', e?.message)
                return NextResponse.json({ error: 'Could not verify the shop balance. Try again shortly.' }, { status: 503 })
            }
            const check = withdrawalApproval(balance, { amount: Number(current.amount), status: current.status })
            if (!check.ok) return NextResponse.json({ error: check.error }, { status: 400 })
        }

        // Pinned to 'pending' for every transition, so a concurrent decision
        // cannot be overwritten (zero rows -> PGRST116 -> 409).
        const { data, error } = await (supabaseService as any)
            .from('withdrawals')
            .update({
                status,
                admin_notes: adminNotes,
                updated_at: new Date().toISOString()
            })
            .eq('id', id)
            .eq('status', 'pending')
            .select()
            .single()

        if (error) {
            if (error.code === 'PGRST116') {
                return NextResponse.json({ error: 'This withdrawal is no longer pending.' }, { status: 409 })
            }
            throw error
        }

        // If approved, you might want to create a notification for the user
        if (status === 'approved' || status === 'rejected') {
            await supabaseService.from('notifications').insert({
                user_id: data.user_id,
                title: `Withdrawal ${status.charAt(0).toUpperCase() + status.slice(1)}`,
                message: status === 'approved' 
                    ? `Your withdrawal request for GHS ${data.amount} has been approved.`
                    : `Your withdrawal request for GHS ${data.amount} has been rejected. Note: ${adminNotes || 'No reason provided.'}`,
                type: 'payment_success', // or a more suitable type
                action_url: '/dashboard/my-shop'
            })
        }

        await logAudit(auth, {
            action: 'withdrawal.update',
            targetType: 'withdrawal',
            targetId: String(id),
            summary: `${status === 'approved' ? 'Approved' : 'Rejected'} a withdrawal of GHS ${data.amount}`,
            details: { status, amount: data.amount, userId: data.user_id },
            reason: adminNotes || undefined,
        }, request)

        return NextResponse.json({ success: true, withdrawal: data })
    } catch (error: any) {
        console.error('[AdminWithdrawals] update failed:', error?.code ?? error?.message)
        return NextResponse.json({ error: 'Failed to update the withdrawal' }, { status: 500 })
    }
}
