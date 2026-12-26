// workers/redis-throttle-breaker.ts
//
// A circuit breaker for the one Redis failure mode that this fleet makes
// worse by retrying.
//
// On 5 Nov and again on 26 Dec 2026, Upstash started answering commands with
// `ERR Your database has been temporarily rate-limited`. That is a *reply*,
// not a connection failure, so none of the protection in lib/redis.ts applies
// to it: `retryStrategy` only governs reconnects, and the socket here is
// perfectly healthy. BullMQ sees its job fetch reject, emits 'error', and
// immediately fetches again. Measured on 26 Dec: ~25-30 rejections per second
// across the 7 workers, sustained, doing no work whatsoever -- and that storm
// is itself what kept the throttle open. Restarting Upstash did not clear it;
// only restarting this service did, because that was what stopped the storm.
//
// So the fix is to stop asking. On a throttle reply the whole fleet pauses,
// waits, and resumes; if the throttle is still there the wait doubles, to a
// five-minute ceiling.
//
// Nothing is lost by pausing. BullMQ queues live in Redis, not in this
// process: a scheduled post whose moment passes during a pause is picked up on
// resume, exactly as it would be across a deploy. And while the throttle is on
// these jobs cannot complete anyway -- moving a job to completed is itself a
// Redis command -- so the choice is between a pause and a hot loop that
// prolongs the outage, not between a pause and getting work done.

/**
 * Just the three methods the breaker touches, rather than `Worker` itself.
 * BullMQ's `on` is generic over a listener map keyed by event name, which does
 * not narrow to a plain error listener, so depending on the real class here
 * would force every test double to reimplement that whole overload set to no
 * benefit. A real `Worker` satisfies this structurally.
 */
export interface BreakableWorker {
  on(event: 'error', listener: (err: Error) => void): unknown
  off?(event: 'error', listener: (err: Error) => void): unknown
  pause(doNotWaitActive?: boolean): Promise<void>
  resume(): void
}

/**
 * Upstash's throttle replies, plus the adjacent overload replies that want
 * exactly the same response. Matched on substrings because the messages carry
 * variable tails (support addresses, quota numbers) and Upstash has reworded
 * them before now.
 *
 * Deliberately narrow. A broad match here would pause the fleet on ordinary
 * application errors -- a job throwing, a bad Lua script -- and those need to
 * surface and fail, not be smothered by a five-minute sleep.
 */
const THROTTLE_SIGNATURES = [
  'temporarily rate-limited',
  'max requests limit exceeded',
  'max daily request limit exceeded',
  'max number of clients reached',
  'max number of requests exceeded',
  'you have exceeded your',
]

export function isRedisThrottleError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  const haystack = message.toLowerCase()
  return THROTTLE_SIGNATURES.some((signature) => haystack.includes(signature))
}

export interface RedisThrottleBreakerOptions {
  /** First pause length. Doubles on each consecutive trip. */
  basePauseMs?: number
  /** Ceiling for the pause length. */
  maxPauseMs?: number
  /**
   * How long the fleet must run after a resume without another throttle reply
   * before the pause length drops back to `basePauseMs`.
   */
  resetAfterMs?: number
}

export interface RedisThrottleBreaker {
  /**
   * Detach and cancel any pending resume. Call from shutdown, so a pause
   * timer cannot resume workers that are being closed.
   */
  stop(): void
  /** Exposed for tests and for the health endpoint to report on. */
  isPaused(): boolean
  /** Current pause length, i.e. what the next trip would wait. */
  currentPauseMs(): number
}

const DEFAULTS = {
  // Short enough that a brief throttle costs little, long enough that 7
  // workers resuming together don't instantly re-trip it.
  basePauseMs: 5_000,
  // Past this there is no point waiting longer -- at a five-minute cadence the
  // fleet is contributing essentially nothing to Upstash's load, so if the
  // throttle persists it is not us holding it open and a human needs the
  // Upstash console.
  maxPauseMs: 300_000,
  resetAfterMs: 120_000,
} as const

export function installRedisThrottleBreaker(
  workers: BreakableWorker[],
  options: RedisThrottleBreakerOptions = {}
): RedisThrottleBreaker {
  const basePauseMs = options.basePauseMs ?? DEFAULTS.basePauseMs
  const maxPauseMs = options.maxPauseMs ?? DEFAULTS.maxPauseMs
  const resetAfterMs = options.resetAfterMs ?? DEFAULTS.resetAfterMs

  let pauseMs = basePauseMs
  let paused = false
  let stopped = false
  let suppressed = 0
  let resumeTimer: ReturnType<typeof setTimeout> | null = null
  let resetTimer: ReturnType<typeof setTimeout> | null = null

  // unref so a pending timer never keeps the process alive on its own; in a
  // test environment setTimeout has no unref, hence the guard.
  function schedule(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(fn, ms)
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref()
    }
    return timer
  }

  function trip(error: unknown): void {
    if (stopped) return
    if (paused) {
      // Errors keep arriving while the pause is being applied and from any
      // job already in flight. Counted, not logged, so a flood still reads as
      // a flood without becoming one.
      suppressed += 1
      return
    }
    paused = true
    if (resetTimer) {
      clearTimeout(resetTimer)
      resetTimer = null
    }

    const message = error instanceof Error ? error.message : String(error)
    console.error(
      `[redis-breaker] Redis is throttling us — pausing all ${workers.length} workers for ${pauseMs}ms: ${message}`
    )

    // pause(true) -- do not wait for active jobs. Waiting would be pointless
    // here: finishing a job means writing its result to the Redis that is
    // refusing commands, so the wait would just burn the pause window.
    Promise.allSettled(workers.map((worker) => worker.pause(true)))
      .then((results) => {
        const failures = results.filter((r) => r.status === 'rejected')
        if (failures.length > 0) {
          console.error(`[redis-breaker] ${failures.length} worker(s) did not pause cleanly`)
        }
      })
      .finally(() => {
        if (stopped) return
        resumeTimer = schedule(resumeFleet, pauseMs)
      })
  }

  function resumeFleet(): void {
    resumeTimer = null
    if (stopped) return

    const tail = suppressed > 0 ? ` (${suppressed} further throttle replies while paused)` : ''
    suppressed = 0
    console.log(`[redis-breaker] Resuming all ${workers.length} workers after ${pauseMs}ms${tail}`)

    for (const worker of workers) {
      try {
        worker.resume()
      } catch (error) {
        console.error('[redis-breaker] a worker failed to resume:', error)
      }
    }
    paused = false

    // Escalate now rather than on the next trip, so a throttle that is still
    // on when we resume is met with a longer wait instead of a second burst
    // at the same cadence. If it has genuinely cleared, the reset below puts
    // this back to base.
    pauseMs = Math.min(pauseMs * 2, maxPauseMs)
    resetTimer = schedule(() => {
      resetTimer = null
      pauseMs = basePauseMs
    }, resetAfterMs)
  }

  const listener = (error: Error) => {
    if (isRedisThrottleError(error)) trip(error)
  }
  for (const worker of workers) worker.on('error', listener)

  return {
    stop() {
      stopped = true
      if (resumeTimer) clearTimeout(resumeTimer)
      if (resetTimer) clearTimeout(resetTimer)
      resumeTimer = null
      resetTimer = null
      for (const worker of workers) worker.off?.('error', listener)
    },
    isPaused: () => paused,
    currentPauseMs: () => pauseMs,
  }
}
