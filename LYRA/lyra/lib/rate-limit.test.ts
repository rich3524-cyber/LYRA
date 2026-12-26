// lib/rate-limit.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@/lib/redis', () => ({ redis: {}, redisClient: { eval: vi.fn() } }))

import { redisClient } from '@/lib/redis'
import { checkRateLimit, rateLimitResponse, rateLimitUnavailableResponse, getClientIp } from './rate-limit'

const mockEval = vi.mocked(redisClient.eval)

describe('checkRateLimit', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('when Redis is reachable', () => {
    it('allows a request under the limit and reports what is left', async () => {
      mockEval.mockResolvedValue(3)

      expect(await checkRateLimit('user:abc', 5, 600)).toEqual({ allowed: true, remaining: 2 })
    })

    it('allows the request that exactly reaches the limit', async () => {
      mockEval.mockResolvedValue(5)

      expect(await checkRateLimit('user:abc', 5, 600)).toEqual({ allowed: true, remaining: 0 })
    })

    it('denies the request past the limit and floors remaining at zero', async () => {
      mockEval.mockResolvedValue(9)

      expect(await checkRateLimit('user:abc', 5, 600)).toEqual({ allowed: false, remaining: 0 })
    })

    it('namespaces the key and passes the window to the script', async () => {
      mockEval.mockResolvedValue(1)

      await checkRateLimit('klaviyo-subscribe:1.2.3.4', 5, 600)

      expect(mockEval).toHaveBeenCalledWith(
        expect.stringContaining("redis.call('INCR', KEYS[1])"),
        1,
        'ratelimit:klaviyo-subscribe:1.2.3.4',
        600
      )
    })

    // A normal denial must stay distinguishable from a Redis failure, or a
    // caller keying off `degraded` would answer 503 to someone who is simply
    // over their limit.
    it('does not mark a real verdict as degraded', async () => {
      mockEval.mockResolvedValue(9)

      expect((await checkRateLimit('user:abc', 5, 600)).degraded).toBeUndefined()
    })
  })

  describe('when Redis fails', () => {
    // The 26 Dec 2026 outage: Upstash rate-limited the account, so `eval`
    // rejected. The check runs first in most handlers, so an uncaught throw
    // here 500'd the route before it did any of its real work.
    const upstashThrottle = new Error(
      'ERR Your database has been temporarily rate-limited, please contact support@upstash.com'
    )

    it('fails open by default, granting a full budget', async () => {
      mockEval.mockRejectedValue(upstashThrottle)

      expect(await checkRateLimit('user:abc', 5, 600)).toEqual({
        allowed: true,
        remaining: 5,
        degraded: true,
      })
    })

    it('fails open when the policy is explicitly allow', async () => {
      mockEval.mockRejectedValue(upstashThrottle)

      expect(await checkRateLimit('user:abc', 5, 600, 'allow')).toEqual({
        allowed: true,
        remaining: 5,
        degraded: true,
      })
    })

    it('fails closed when the policy is deny', async () => {
      mockEval.mockRejectedValue(upstashThrottle)

      expect(await checkRateLimit('oauth-register:1.2.3.4', 5, 600, 'deny')).toEqual({
        allowed: false,
        remaining: 0,
        degraded: true,
      })
    })

    it('does not rethrow, whatever the policy', async () => {
      mockEval.mockRejectedValue(upstashThrottle)

      await expect(checkRateLimit('user:abc', 5, 600, 'allow')).resolves.toBeDefined()
      await expect(checkRateLimit('user:abc', 5, 600, 'deny')).resolves.toBeDefined()
    })

    // The upstream message is the whole diagnosis -- swallowing it is how the
    // 5 Nov and 26 Dec incidents both stayed opaque for so long.
    it('logs the key and the upstream message', async () => {
      mockEval.mockRejectedValue(upstashThrottle)

      await checkRateLimit('user:abc', 5, 600)

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('ratelimit:user:abc'),
        expect.stringContaining('temporarily rate-limited')
      )
    })

    it('says which way it failed in the log line', async () => {
      mockEval.mockRejectedValue(upstashThrottle)

      await checkRateLimit('a', 5, 600, 'allow')
      expect(console.error).toHaveBeenLastCalledWith(
        expect.stringContaining('failing open'),
        expect.anything()
      )

      await checkRateLimit('b', 5, 600, 'deny')
      expect(console.error).toHaveBeenLastCalledWith(
        expect.stringContaining('failing closed'),
        expect.anything()
      )
    })

    it('handles a non-Error rejection without throwing', async () => {
      mockEval.mockRejectedValue('connection lost')

      expect(await checkRateLimit('user:abc', 5, 600)).toEqual({
        allowed: true,
        remaining: 5,
        degraded: true,
      })
    })
  })
})

describe('rateLimitResponse', () => {
  it('is a 429', async () => {
    const res = rateLimitResponse()

    expect(res.status).toBe(429)
    expect(await res.json()).toEqual({ error: 'Too many requests, please try again shortly.' })
  })
})

describe('rateLimitUnavailableResponse', () => {
  // 503 not 429: the caller has not spent its own budget, so a client that
  // honours Retry-After should come back and succeed.
  it('is a 503 carrying Retry-After', async () => {
    const res = rateLimitUnavailableResponse()

    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('60')
    expect(await res.json()).toEqual({
      error: 'Service temporarily unavailable, please try again shortly.',
    })
  })
})

describe('getClientIp', () => {
  function reqWith(headers: Record<string, string>) {
    return new Request('http://localhost/api/anything', { headers })
  }

  it('takes the first entry of x-forwarded-for', () => {
    expect(getClientIp(reqWith({ 'x-forwarded-for': '1.2.3.4, 5.6.7.8' }))).toBe('1.2.3.4')
  })

  it('trims whitespace around the chosen entry', () => {
    expect(getClientIp(reqWith({ 'x-forwarded-for': '  1.2.3.4  , 5.6.7.8' }))).toBe('1.2.3.4')
  })

  it('falls back to x-real-ip', () => {
    expect(getClientIp(reqWith({ 'x-real-ip': '9.9.9.9' }))).toBe('9.9.9.9')
  })

  it('returns "unknown" when neither header is present', () => {
    expect(getClientIp(reqWith({}))).toBe('unknown')
  })
})
