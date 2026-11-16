import { createServerClient } from './supabase'
import { sendWalletTopupSuccessEmail } from './email-service'
import { sendWalletTopupSuccessSMS, sendRoleUpgradeSuccessSMS } from './sms-service'
import { calculatePaystackFee } from './utils'
import { roleConfig, getRoleConfig } from '@/lib/roles'
import { placeOrder } from './orders'
import { decideUpgradeRoleChange, needsRoleRanks, rankMap, upgradeSkipMessage } from './upgrade-role'
import { upgradeSkipAlert } from './alerts'

// All GST- guest/shop orders are initialized with this fixed Paystack fee
// percentage (see app/api/guest/purchase/initialize/route.ts).
const GUEST_PAYSTACK_FEE_PERCENT = 1.95

export interface PaymentResult {
    success: boolean
    error?: string
    alreadyProcessed?: boolean
    /** Upgrade completed but the role was left as-is (would have been a downgrade). */
    roleChangeSkipped?: boolean
    /** User-facing explanation accompanying roleChangeSkipped. */
    message?: string
}

/**
 * Completion flips the row to 'completed' BEFORE applying its effect (credit /
 * role grant). If the effect fails, put the row back to 'pending' (only if it is
 * still 'completed') so a later webhook/poll retries instead of seeing
 * alreadyProcessed forever with nothing applied.
 */
async function revertToPending(supabase: any, paymentId: string, tag: string): Promise<void> {
    const { error: revertError } = await (supabase
        .from('wallet_payments') as any)
        .update({ status: 'pending', updated_at: new Date().toISOString() })
        .eq('id', paymentId)
        .eq('status', 'completed')
    if (revertError) {
        console.error(`${tag} Could not revert payment to pending:`, paymentId, revertError.code)
    }
}

/**
 * Processes a completed payment by updating the status, 
 * crediting the wallet, logging the transaction, and notifying the user.
 * This is designed to be idempotent.
 */
export async function processCompletedWalletPayment(reference: string, providerMetadata?: any): Promise<PaymentResult> {
    const supabase = createServerClient()

    console.log(`[PaymentProcess] Starting Wallet Payment Process for ref: ${reference}`);

    // 1. Get payment record
    const { data: paymentData, error: paymentError } = await supabase
        .from('wallet_payments')
        .select('*')
        .eq('reference', reference)
        .single()

    const payment = paymentData as any

    if (paymentError || !payment) {
        console.error('[PaymentProcess] Payment not found for reference:', reference, paymentError);
        return { success: false, error: 'Payment not found' }
    }

    // Do not log metadata: direct-buy rows carry the recipient phone number.
    console.log(`[PaymentProcess] Found payment record. Current status: ${payment.status}`);

    // Redirect to upgrade process if this is actually a role upgrade
    const isUpgrade = !!payment.metadata?.target_role || reference.startsWith('upgrade_') || reference.startsWith('agent_upgrade_')
    if (isUpgrade) {
        console.log('[PaymentProcess] Routing to Upgrade Process for ref:', reference)
        return processCompletedUpgradePayment(reference, providerMetadata)
    }

    // Verify the amount Paystack actually charged matches the payment's
    // expected total (amount + fee), so a wallet can't be credited for less.
    if (providerMetadata?.amount !== undefined && providerMetadata?.amount !== null) {
        const expectedKobo = Math.round(Number(payment.total_amount) * 100)
        if (providerMetadata.amount !== expectedKobo) {
            console.error(`[PaymentProcess] AMOUNT MISMATCH for ${reference}: expected ${expectedKobo}, got ${providerMetadata.amount}`)
            return { success: false, error: 'Amount mismatch' }
        }
    }

    // 2. Atomic Update (Idempotency Check)
    console.log(`[PaymentProcess] Attempting atomic status update to 'completed' for payment ${payment.id}...`);

    // Merge metadata to preserve original info (like upgrade_type) while adding provider data
    const mergedMetadata = {
        ...(typeof payment.metadata === 'object' ? payment.metadata : {}),
        provider_data: providerMetadata,
        processed_at: new Date().toISOString()
    };

    const { data: updatedPayment, error: updatePaymentError } = await (supabase
        .from('wallet_payments') as any)
        .update({
            status: 'completed',
            metadata: mergedMetadata,
            updated_at: new Date().toISOString(),
        })
        .eq('id', payment.id)
        .eq('status', 'pending')
        .select()
        .single()

    if (updatePaymentError) {
        if (updatePaymentError.code === 'PGRST116') {
            console.log(`[PaymentProcess] Payment ${payment.id} already processed or not pending (code: PGRST116).`);
            return { success: true, alreadyProcessed: true }
        }
        console.error('[PaymentProcess] Update wallet_payments status error:', updatePaymentError)
        return { success: false, error: 'Failed to update payment status' }
    }

    if (!updatedPayment) {
        console.log(`[PaymentProcess] No row updated for payment ${payment.id}.`);
        return { success: true, alreadyProcessed: true }
    }

    console.log(`[PaymentProcess] Status update SUCCESSFUL for payment ${payment.id}. Crediting wallet...`);

    // 4. Credit wallet (atomic RPC - avoids read-then-write race, see M1)
    const { data: walletData, error: walletError } = await supabase
        .rpc('credit_wallet', { p_wallet_id: payment.wallet_id, p_amount: payment.amount })
        .single()

    const wallet = walletData as any

    if (walletError || !wallet) {
        console.error('[PaymentProcess] Credit wallet error:', payment.wallet_id, walletError)
        // The row was flipped to 'completed' before the credit. Put it back to
        // 'pending' so a later webhook/poll retries the credit instead of
        // seeing alreadyProcessed forever with no money credited.
        await revertToPending(supabase, payment.id, '[PaymentProcess]')
        return { success: false, error: 'Failed to credit wallet' }
    }

    // 5. Create transaction record
    const { error: txnError } = await (supabase.from('wallet_transactions') as any).insert({
        wallet_id: payment.wallet_id,
        user_id: payment.user_id,
        type: 'credit',
        amount: payment.amount,
        description: 'Wallet top-up via Paystack',
        reference: reference,
        source: 'payment',
        status: 'completed',
    })

    if (txnError) {
        console.error('[PaymentProcess] Transaction log error:', txnError)
    }

    // 6. Create notification
    const { error: notifyError } = await (supabase.from('notifications') as any).insert({
        user_id: payment.user_id,
        title: 'Wallet Topped Up',
        message: `Your wallet has been credited with GHS ${payment.amount.toFixed(2)}`,
        type: 'payment_success',
        action_url: '/dashboard/wallet',
    })

    if (notifyError) {
        console.error('[PaymentProcess] Notification error:', notifyError)
    }

    // 7. Send email notification
    try {
        // Get user details for email
        const { data: userData } = await supabase
            .from('users')
            .select('email, first_name, phone_number')
            .eq('id', payment.user_id)
            .single()

        if (userData) {
            const newBalance = wallet.balance
            await sendWalletTopupSuccessEmail(
                (userData as any).email,
                (userData as any).first_name || 'Customer',
                payment.amount,
                reference,
                newBalance
            )

            // Send SMS notification
            if ((userData as any).phone_number) {
                await sendWalletTopupSuccessSMS(
                    (userData as any).phone_number,
                    {
                        amount: payment.amount,
                        newBalance
                    }
                ).then(res => console.log('[PaymentProcess] SMS Result:', res))
                    .catch(err => console.error('[PaymentProcess] SMS error:', err))
            } else {
                console.warn('[PaymentProcess] No phone number found for user:', payment.user_id)
            }

        }
    } catch (emailError) {
        // Don't fail the payment process if email fails
        console.error('[PaymentProcess] Email notification error:', emailError)
    }

    return { success: true }
}

/**
 * Completes a direct-buy (`DBY-`) payment: credit the wallet exactly the
 * package price via the normal top-up path (amount-checked, idempotent), then
 * place the order with the payment reference as the idempotency key.
 *
 * placeOrder is attempted on EVERY call, including when the credit step
 * reports alreadyProcessed, so a retry (poll or webhook) heals a payment that
 * was credited but whose order failed. If the order cannot be placed the
 * money stays in the wallet and `orderFailed` is reported.
 */
export async function processCompletedDirectBuy(
    reference: string,
    providerMetadata: any,
    sb?: any,
): Promise<PaymentResult & { orderFailed?: boolean; pending?: boolean }> {
    const supabase = sb ?? createServerClient()

    const credit = await processCompletedWalletPayment(reference, providerMetadata)
    if (!credit.success) return credit

    // Only buy against a payment that is actually completed. An
    // `alreadyProcessed` result can also mean the row is failed/cancelled;
    // placing an order then would spend wallet money that was never paid in.
    const { data: payment } = await supabase
        .from('wallet_payments')
        .select('user_id, status, metadata')
        .eq('reference', reference)
        .maybeSingle()

    if (!payment || payment.status !== 'completed') {
        console.error(`[DirectBuy] Payment ${reference} is not completed; not placing order`)
        return { success: false, error: 'Payment not completed' }
    }

    // processCompletedWalletPayment flips the row to 'completed' BEFORE it
    // credits, so `alreadyProcessed` does not prove the money landed: another
    // call may still be between the flip and credit_wallet. Require the credit
    // transaction row (written right after a successful credit) before
    // spending the wallet; otherwise report a non-terminal pending.
    if (credit.alreadyProcessed) {
        const { data: creditTxns } = await supabase
            .from('wallet_transactions')
            .select('id')
            .eq('user_id', payment.user_id)
            .eq('reference', reference)
            .eq('type', 'credit')
            .limit(1)
        if (!Array.isArray(creditTxns) || creditTxns.length === 0) {
            console.log(`[DirectBuy] Credit not yet recorded for ${reference}; not placing order yet`)
            return { success: true, pending: true, alreadyProcessed: true }
        }
    }

    const meta = (payment.metadata ?? {}) as any
    const result = await placeOrder({
        userId: payment.user_id,
        packageId: meta.package_id,
        phoneNumber: meta.phone_number,
        idempotencyKey: reference,
        source: 'direct_buy',
    }, supabase)

    if (result.ok) return { success: true, alreadyProcessed: credit.alreadyProcessed }

    // A concurrent attempt (webhook vs poll) may have won the insert race; the
    // loser gets order_failed and is refunded by placeOrder. Treat the
    // payment as fulfilled if the keyed order exists.
    const { data: existing } = await supabase
        .from('orders')
        .select('id')
        .eq('user_id', payment.user_id)
        .eq('idempotency_key', reference)
        .maybeSingle()
    if (existing) return { success: true, alreadyProcessed: credit.alreadyProcessed }

    console.error(`[DirectBuy] Order not placed for ${reference}: ${result.code}`)
    return { success: true, orderFailed: true, alreadyProcessed: credit.alreadyProcessed }
}

/**
 * Processes a completed upgrade payment by updating the user's role 
 * and extending their agent membership duration.
 */
export async function processCompletedUpgradePayment(reference: string, providerMetadata: any): Promise<PaymentResult> {
    const supabase = createServerClient()

    console.log(`[UpgradeProcess] Starting Upgrade Process for ref: ${reference}`);

    // 1. Get payment record
    const { data: paymentData, error: paymentError } = await supabase
        .from('wallet_payments')
        .select('*')
        .eq('reference', reference)
        .single()

    const payment = paymentData as any

    if (paymentError || !payment) {
        console.error('[UpgradeProcess] Payment not found for reference:', reference, paymentError);
        return { success: false, error: 'Payment not found' }
    }

    console.log(`[UpgradeProcess] Found payment record. ID: ${payment.id}, Current status: ${payment.status}`);

    // Verify the amount Paystack actually charged matches the payment's
    // expected total (amount + fee), so a role can't be granted for less.
    if (providerMetadata?.amount !== undefined && providerMetadata?.amount !== null) {
        const expectedKobo = Math.round(Number(payment.total_amount) * 100)
        if (providerMetadata.amount !== expectedKobo) {
            console.error(`[PaymentProcess] AMOUNT MISMATCH for ${reference}: expected ${expectedKobo}, got ${providerMetadata.amount}`)
            return { success: false, error: 'Amount mismatch' }
        }
    }

    // 2. Atomic Update (Idempotency Check)
    console.log(`[UpgradeProcess] Attempting atomic status update to 'completed' for payment ID: ${payment.id}, reference: ${reference}...`);
    console.log(`[UpgradeProcess] Condition: status = 'pending'`);

    // Merge metadata to preserve original info (like upgrade_type, plan_days)
    const mergedMetadata = {
        ...(typeof payment.metadata === 'object' ? payment.metadata : {}),
        provider_data: providerMetadata,
        processed_at: new Date().toISOString()
    };

    const { data: updatedPayment, error: updatePaymentError, status: httpStatus, statusText } = await (supabase
        .from('wallet_payments') as any)
        .update({
            status: 'completed',
            metadata: mergedMetadata,
            updated_at: new Date().toISOString(),
        })
        .eq('id', payment.id)
        .eq('status', 'pending')
        .select()
        .single()

    if (updatePaymentError) {
        console.error('[UpgradeProcess] Update wallet_payments status call failed:', {
            error: updatePaymentError,
            httpStatus,
            statusText,
            paymentId: payment.id,
            currentStatus: payment.status
        });

        if (updatePaymentError.code === 'PGRST116') {
            console.log(`[UpgradeProcess] Payment ${payment.id} already processed or not pending (code: PGRST116).`);
            return { success: true, alreadyProcessed: true }
        }
        return { success: false, error: `Failed to update payment status: ${updatePaymentError.message}` }
    }

    if (!updatedPayment) {
        console.log(`[UpgradeProcess] No row updated for payment ${payment.id}.`);
        return { success: true, alreadyProcessed: true }
    }

    console.log(`[UpgradeProcess] Status update SUCCESSFUL. Proceeding with user upgrade...`);

    // 3. Get User details
    const { data: userData, error: userError } = await supabase
        .from('users')
        .select('role, email, first_name, phone_number')
        .eq('id', payment.user_id)
        .single()

    const user = userData as any

    if (userError || !user) {
        console.error('[UpgradeProcess] User not found:', payment.user_id)
        await revertToPending(supabase, payment.id, '[UpgradeProcess]')
        return { success: false, error: 'User not found' }
    }

    const targetRole = (payment.metadata as any)?.target_role || 'agent'

    // 3b. Never lower a role. A late completion of an older pending upgrade
    // (e.g. the sweep finishing a stale 'agent' payment after the user bought
    // 'dealer' or became an admin) keeps the row 'completed' but skips the
    // role write. See lib/upgrade-role.ts.
    let ranks: Record<string, number> | undefined
    if (needsRoleRanks(user.role, targetRole)) {
        const rows: { slug: string; rank: number }[] = []
        for (const slug of [user.role, targetRole]) {
            const { data: roleRow, error: roleErr } = await (supabase as any).from('roles').select('slug, rank').eq('slug', slug).maybeSingle()
            if (roleErr) {
                // A transient read failure must not become a permanent skip: put the
                // row back to pending so the next webhook/poll/sweep re-evaluates.
                console.error(`[UpgradeProcess] roles lookup failed for payment ${payment.id}:`, roleErr.code)
                await revertToPending(supabase, payment.id, '[UpgradeProcess]')
                return { success: false, error: 'Failed to load roles' }
            }
            if (roleRow) rows.push(roleRow)
        }
        ranks = rankMap(rows)
    }
    const decision = decideUpgradeRoleChange({ currentRole: user.role, targetRole, ranks })
    if (!decision.grant) {
        console.warn(`[UpgradeProcess] Role write skipped for payment ${payment.id}: current=${user.role} target=${targetRole} reason=${decision.reason}`)
        const message = upgradeSkipMessage(decision.reason, getRoleConfig(targetRole).label, getRoleConfig(user.role).label)

        // Mark the payment so /api/pay/status (and replays) can say "paid, role unchanged".
        await (supabase.from('wallet_payments') as any)
            .update({ metadata: { ...mergedMetadata, role_change: { skipped: true, reason: decision.reason, current_role: user.role } } })
            .eq('id', payment.id)

        await (supabase.from('notifications') as any).insert({
            user_id: payment.user_id,
            title: 'Upgrade Payment Received',
            message,
            type: 'system',
            action_url: '/dashboard',
        })

        // Visible admin signal: the customer paid and got no role change.
        const { error: alertErr } = await (supabase as any).from('admin_alerts').insert(upgradeSkipAlert({
            paymentId: payment.id,
            reference,
            userId: payment.user_id,
            currentRole: user.role,
            targetRole,
            reason: decision.reason,
        }))
        if (alertErr) console.error(`[UpgradeProcess] admin alert insert failed for payment ${payment.id}:`, alertErr.code)

        return { success: true, roleChangeSkipped: true, message }
    }

    // 4. Update user role permanently (and activate account if suspended)
    const { error: updateUserError } = await (supabase
        .from('users') as any)
        .update({
            role: targetRole,
            status: 'active',
            updated_at: new Date().toISOString(),
        })
        .eq('id', payment.user_id)

    if (updateUserError) {
        console.error('[UpgradeProcess] Update user error:', updateUserError)
        // Same flag-before-effect revert as the wallet credit: a retry must grant the role.
        await revertToPending(supabase, payment.id, '[UpgradeProcess]')
        return { success: false, error: 'Failed to update user role' }
    }

    // 5. Create notification
    await (supabase.from('notifications') as any).insert({
        user_id: payment.user_id,
        title: 'Upgrade Successful',
        message: `Congratulations! Your membership has been upgraded to ${targetRole}.`,
        type: 'system',
        action_url: '/dashboard',
    })

    // 6. Send SMS notification
    try {
        if (user.phone_number) {
            const { data: roleRow } = await (supabase as any).from('roles').select('label').eq('slug', targetRole).maybeSingle()
            const tierLabel = roleRow?.label || roleConfig[targetRole as keyof typeof roleConfig]?.label || targetRole
            await sendRoleUpgradeSuccessSMS(
                user.phone_number,
                user.first_name || 'Member',
                tierLabel,
            )
        }
    } catch (smsError) {
        console.error('[UpgradeProcess] SMS error:', smsError)
        // Don't fail the transaction if SMS fails
    }

    return { success: true }
}

/**
 * Processes a completed shop/storefront order.
 */
export async function processCompletedShopOrder(reference: string, providerMetadata: any): Promise<PaymentResult> {
    const supabase = createServerClient()

    console.log(`[ShopOrderProcess] Starting Shop Order Completion for ref: ${reference}`);

    // 1. Get order record and join with shop metadata
    const { data: orderData, error: orderError } = await supabase
        .from('orders')
        .select(`
            *,
            shops (
                user_id,
                name
            )
        `)
        .eq('reference', reference)
        .single()

    if (orderError || !orderData) {
        console.error('[ShopOrderProcess] Order not found for reference:', reference, orderError);
        return { success: false, error: 'Order not found' }
    }

    const order = orderData as any
    console.log(`[ShopOrderProcess] Found order ID: ${order.id}, Status: ${order.status}`);

    // 2. Atomic Update (Idempotency Check)
    if (order.status !== 'pending') {
        console.log(`[ShopOrderProcess] Order ${order.id} already processed (status: ${order.status}).`);
        return { success: true, alreadyProcessed: true }
    }

    // 2b. Verify the amount Paystack actually charged matches the order's
    // expected total (price + fee), so the order can't be marked paid for less.
    const expectedFee = calculatePaystackFee(order.price, GUEST_PAYSTACK_FEE_PERCENT)
    const expectedAmountKobo = Math.round((order.price + expectedFee) * 100)
    const paidAmountKobo = providerMetadata?.amount

    if (paidAmountKobo !== expectedAmountKobo) {
        console.error(`[ShopOrderProcess] AMOUNT MISMATCH for order ${order.id} (${reference}): expected ${expectedAmountKobo}, got ${paidAmountKobo}`);
        return { success: false, error: 'Amount mismatch' }
    }

    // Merge metadata
    const mergedMetadata = {
        ...(typeof order.payment_metadata === 'object' ? order.payment_metadata : {}),
        provider_data: providerMetadata,
        processed_at: new Date().toISOString()
    };

    const { data: updatedOrder, error: updateOrderError } = await (supabase
        .from('orders') as any)
        .update({
            status: 'pending_download',
            payment_status: 'paid',
            payment_metadata: mergedMetadata,
            updated_at: new Date().toISOString(),
        })
        .eq('id', order.id)
        .eq('status', 'pending')
        .select()
        .single()

    if (updateOrderError || !updatedOrder) {
        console.error('[ShopOrderProcess] Failed to update order status:', updateOrderError);
        return { success: false, error: 'Failed to update order status' }
    }

    // 3. Notify Shop Owner
    if (order.shop_id && order.shops?.user_id) {
        await (supabase.from('notifications') as any).insert({
            user_id: order.shops.user_id,
            title: 'New Shop Sale!',
            message: `You just made a sale of ${order.bundle_size} on ${order.shops.name}. Profit: GHS ${order.profit_amount?.toFixed(2)}`,
            type: 'system',
            action_url: '/dashboard/my-shop',
        })
    }

    return { success: true }
}
