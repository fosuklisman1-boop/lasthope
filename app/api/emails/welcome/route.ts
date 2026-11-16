import { NextRequest, NextResponse } from 'next/server'
import { sendWelcomeEmail, sendAdminNewUserAlert } from '@/lib/email-service'
import { sendWelcomeSMS } from '@/lib/sms-service'
import { createServerClient } from '@/lib/supabase'
import { checkRateLimit, getTrustedClientIp } from '@/lib/rate-limit'
import { ipBucketKey } from '@/lib/client-ip'
import { decideWelcome, isRecentSignup, normalizeSignupEmail } from '@/lib/welcome-gate'

export const dynamic = 'force-dynamic'

const ONCE_WINDOW_SECONDS = 7 * 24 * 60 * 60

// Same answer for unknown, old, already-welcomed and freshly-welcomed users so
// the route cannot be used to enumerate accounts.
const accepted = () => NextResponse.json({ ok: true }, { status: 202 })

/**
 * Sends the welcome email/SMS and the admin new-user alert right after signup.
 * Called anonymously from app/auth/signup. Only the email in the body is used:
 * it must belong to a `users` row created in the last 15 minutes, and each user
 * is welcomed at most once. Name and phone come from the DB row.
 */
export async function POST(request: NextRequest) {
    try {
        // Unknown IP: skip the per-IP bucket (no shared global bucket); the
        // recent-signup window and the once-per-user guard still apply.
        const ipKey = ipBucketKey('welcome-ip', getTrustedClientIp(request))
        if (!ipKey) console.error('[WelcomeEmail] no trusted client IP; per-IP limit skipped')
        const ipLimit = ipKey ? await checkRateLimit(ipKey, 5, 600, { failClosed: true }) : { allowed: true, retryAfterSeconds: 0 }
        if (!ipLimit.allowed) {
            return NextResponse.json(
                { error: 'Too many requests. Please try again later.' },
                { status: 429, headers: { 'Retry-After': String(ipLimit.retryAfterSeconds) } }
            )
        }

        let body: any = null
        try { body = await request.json() } catch { return accepted() }
        const email = normalizeSignupEmail(body?.email)
        if (!email) return accepted()

        const supabase = createServerClient()
        const { data: userRow } = await (supabase as any)
            .from('users')
            .select('id, email, first_name, last_name, phone_number, created_at')
            .eq('email', email)
            .maybeSingle()

        const now = new Date()
        // Only spend the once-per-user slot for a genuinely recent signup.
        let firstSend = false
        if (userRow && isRecentSignup(userRow.created_at, now)) {
            // Fail closed: if the once-only guard cannot be checked, do not send.
            firstSend = (await checkRateLimit(`welcome-once:${userRow.id}`, 1, ONCE_WINDOW_SECONDS, { failClosed: true })).allowed
        }

        const decision = decideWelcome({ user: userRow ?? null, now, firstSend })
        if (!decision.send) return accepted()

        const firstName: string = userRow.first_name || 'Customer'
        const toEmail: string = userRow.email || email

        const welcomeResult = await sendWelcomeEmail(toEmail, firstName)
        if (!welcomeResult.success) {
            console.error('[WelcomeEmail] Failed to send welcome email')
        }

        if (userRow.phone_number) {
            sendWelcomeSMS(userRow.phone_number, firstName)
                .catch(() => console.error('[WelcomeEmail] Welcome SMS failed'))
        }

        sendAdminNewUserAlert({
            firstName,
            lastName: userRow.last_name || '',
            email: toEmail,
            phoneNumber: userRow.phone_number || 'Not provided',
        }).catch(() => console.error('[WelcomeEmail] Admin notification failed'))

        return accepted()
    } catch (error: any) {
        console.error('[WelcomeEmail] Error:', error?.message)
        return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
    }
}
