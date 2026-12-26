import { NextResponse } from 'next/server'
import { redisClient } from '@/lib/redis'

// Fixed-window counter. Good enough for abuse/cost protection on expensive
// routes (LLM calls, headless-Chromium PDF rendering, S3 uploads) -- doesn't
// need the precision of a sliding-window or token-bucket algorithm.
//
// INCR and EXPIRE run as a single Lua script (one atomic round-trip), not two
// separate commands -- a process crash or connection drop between two
// separate INCR/EXPIRE calls would leave the key with no TTL, permanently
// exhausting that bucket (every future request keeps incrementing a counter
// that never resets, once the current process count is above the limit).
const RATE_LIMIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return count
`

/**
 * What a Redis failure should mean for the request being checked.
 *
 * `allow` (fail open) is the default because this limiter is a safeguard
 * against cost and abuse, not an access-control decision -- authorisation is
 * `requireAuth` plus the workspace-access check, which are unaffected by
 * Redis. Taking the whole authenticated product surface down to preserve a
 * spend cap is the wrong trade, and is exactly what happened on 26 Dec 2026:
 * Upstash rate-limited the account, `eval` threw, and because the check runs
 * first in most handlers the route 500'd before doing any of its real work.
 *
 * `deny` (fail closed) is for the handful of *unauthenticated* routes, where
 * there is no account to attribute abuse to and the thing being protected is
 * an external system that costs money or accrues junk state (Auth0 client
 * creation, Klaviyo list writes). Those limits are deliberately tiny -- 5 per
 * 10 minutes -- so refusing during an outage denies almost no legitimate
 * traffic, while failing open there would leave an unauthenticated write path
 * wide open to a single IP for the duration.
 */
export type RateLimitErrorPolicy = 'allow' | 'deny'

export interface RateLimitResult {
  allowed: boolean
  remaining: number
  /**
   * Set when the verdict came from Redis being unreachable rather than from a
   * real count, so a caller can distinguish "you are over your limit" from
   * "we could not tell" and answer 503 rather than 429.
   */
  degraded?: boolean
}

export async function checkRateLimit(
  key: string,
  limit: number,
  windowSeconds: number,
  onError: RateLimitErrorPolicy = 'allow'
): Promise<RateLimitResult> {
  const fullKey = `ratelimit:${key}`
  try {
    const count = await redisClient.eval(RATE_LIMIT_SCRIPT, 1, fullKey, windowSeconds) as number
    return { allowed: count <= limit, remaining: Math.max(0, limit - count) }
  } catch (error) {
    // Not throttled the way lib/redis.ts throttles its connection errors: that
    // guards a 7-worker reconnect loop running at ~25/s, whereas this is
    // request-scoped on routes that are expensive and therefore low-volume.
    // One line per affected request is what makes the fault legible at all --
    // for an upstream ReplyError ("your database has been temporarily
    // rate-limited") the message is the entire diagnosis.
    console.error(
      `[rate-limit] Redis unavailable for "${fullKey}" — failing ${onError === 'allow' ? 'open' : 'closed'}:`,
      error instanceof Error ? error.message : error
    )
    return onError === 'allow'
      ? { allowed: true, remaining: limit, degraded: true }
      : { allowed: false, remaining: 0, degraded: true }
  }
}

export function rateLimitResponse(): NextResponse {
  return NextResponse.json({ error: 'Too many requests, please try again shortly.' }, { status: 429 })
}

/**
 * For a `deny`-policy caller that was refused because Redis was unreachable.
 * 503 rather than 429 because the client did nothing wrong and its own
 * budget is untouched -- and `Retry-After` tells a well-behaved client (an
 * MCP connector retrying registration, say) to come back rather than spin.
 */
export function rateLimitUnavailableResponse(): NextResponse {
  return NextResponse.json(
    { error: 'Service temporarily unavailable, please try again shortly.' },
    { status: 503, headers: { 'Retry-After': '60' } }
  )
}

// Best-effort client IP for unauthenticated routes. Netlify/most proxies set
// x-forwarded-for; this is not spoof-proof but is only used to rate-limit an
// unauthenticated route, not for any security-sensitive access decision.
export function getClientIp(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for')
  if (forwarded) return forwarded.split(',')[0].trim()
  return req.headers.get('x-real-ip') ?? 'unknown'
}
