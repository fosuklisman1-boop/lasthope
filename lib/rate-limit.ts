import { createServerClient } from './supabase'
import { clientIpFromHeaders } from './client-ip'

export interface RateLimitResult {
    allowed: boolean
    remaining: number
    retryAfterSeconds: number
}

/**
 * Atomically checks and increments a sliding-window rate-limit bucket via the
 * check_rate_limit RPC (SECURITY DEFINER, service_role only - see migration
 * rate_limit_buckets). Fails open (allows the request) if the check itself
 * errors, so a DB hiccup never blocks payments.
 */
export async function checkRateLimit(key: string, maxAttempts: number, windowSeconds: number): Promise<RateLimitResult> {
    const supabase = createServerClient()

    const { data, error } = await supabase
        .rpc('check_rate_limit', {
            p_key: key,
            p_max_attempts: maxAttempts,
            p_window_seconds: windowSeconds,
        })
        .single()

    if (error || !data) {
        console.error('[RateLimit] Check failed, allowing request:', error)
        return { allowed: true, remaining: maxAttempts, retryAfterSeconds: 0 }
    }

    const result = data as any
    return {
        allowed: result.allowed,
        remaining: result.remaining,
        retryAfterSeconds: result.retry_after_seconds,
    }
}

/**
 * Trusted client IP for IP-keyed rate limits. On Vercel, x-vercel-forwarded-for
 * and x-real-ip are set by the platform proxy and cannot be spoofed by the
 * client; otherwise the RIGHT-most x-forwarded-for hop is used. The left-most
 * x-forwarded-for entry (attacker-controlled) is never used. See lib/client-ip.ts.
 */
export function getTrustedClientIp(request: Request): string {
    return clientIpFromHeaders(request.headers)
}

/**
 * Legacy name kept for existing callers. It used to trust the left-most
 * x-forwarded-for entry (spoofable); it is now the trusted implementation.
 */
export const getClientIp = getTrustedClientIp
