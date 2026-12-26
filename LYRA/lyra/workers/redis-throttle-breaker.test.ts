// workers/redis-throttle-breaker.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { installRedisThrottleBreaker, isRedisThrottleError } from './redis-throttle-breaker'

// The exact reply Upstash sent on 5 Nov and 26 Dec 2026.
const UPSTASH_THROTTLE = new Error(
  'ERR Your database has been temporarily rate-limited, please contact support@upstash.com for further details.'
)

type Listener = (err: Error) => void

function fakeWorker() {
  const listeners: Listener[] = []
  return {
    listeners,
    pause: vi.fn().mockResolvedValue(undefined),
    resume: vi.fn(),
    on: vi.fn((event: string, listener: Listener) => {
      if (event === 'error') listeners.push(listener)
    }),
    off: vi.fn((event: string, listener: Listener) => {
      if (event !== 'error') return
      const i = listeners.indexOf(listener)
      if (i >= 0) listeners.splice(i, 1)
    }),
    emitError(err: Error) {
      for (const l of [...listeners]) l(err)
    },
  }
}

function fleet(n = 3) {
  return Array.from({ length: n }, fakeWorker)
}

describe('isRedisThrottleError', () => {
  it('recognises the Upstash throttle reply', () => {
    expect(isRedisThrottleError(UPSTASH_THROTTLE)).toBe(true)
  })

  it.each([
    'ERR max requests limit exceeded',
    'ERR max daily request limit exceeded',
    'ERR max number of clients reached',
    'You have exceeded your daily quota',
  ])('recognises the adjacent overload reply: %s', (message) => {
    expect(isRedisThrottleError(new Error(message))).toBe(true)
  })

  it('is case insensitive', () => {
    expect(isRedisThrottleError(new Error('TEMPORARILY RATE-LIMITED'))).toBe(true)
  })

  it('handles a non-Error value', () => {
    expect(isRedisThrottleError('temporarily rate-limited')).toBe(true)
    expect(isRedisThrottleError(null)).toBe(false)
    expect(isRedisThrottleError(undefined)).toBe(false)
  })

  // The whole point of matching narrowly: a broad match would pause the fleet
  // for minutes on ordinary job failures.
  it.each([
    'connect ECONNREFUSED 127.0.0.1:6379',
    'Job failed: Anthropic API returned 500',
    'NOSCRIPT No matching script',
    'WRONGPASS invalid username-password pair',
    'Socket closed unexpectedly',
  ])('does not match the unrelated error: %s', (message) => {
    expect(isRedisThrottleError(new Error(message))).toBe(false)
  })
})

describe('installRedisThrottleBreaker', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('pauses every worker when any one of them reports a throttle', async () => {
    const workers = fleet(3)
    installRedisThrottleBreaker(workers, { basePauseMs: 5000 })

    workers[1].emitError(UPSTASH_THROTTLE)
    await vi.advanceTimersByTimeAsync(0)

    for (const w of workers) expect(w.pause).toHaveBeenCalledTimes(1)
  })

  // Waiting for active jobs would burn the pause window, since completing a
  // job is itself a Redis write against the database that is refusing them.
  it('pauses without waiting for active jobs', async () => {
    const workers = fleet(1)
    installRedisThrottleBreaker(workers)

    workers[0].emitError(UPSTASH_THROTTLE)
    await vi.advanceTimersByTimeAsync(0)

    expect(workers[0].pause).toHaveBeenCalledWith(true)
  })

  it('ignores errors that are not throttle replies', async () => {
    const workers = fleet(2)
    installRedisThrottleBreaker(workers)

    workers[0].emitError(new Error('connect ECONNREFUSED 127.0.0.1:6379'))
    workers[0].emitError(new Error('Job failed: provider timeout'))
    await vi.advanceTimersByTimeAsync(0)

    for (const w of workers) expect(w.pause).not.toHaveBeenCalled()
  })

  // This is the bug being fixed: 7 workers rejecting ~25-30 times a second.
  // The breaker must collapse that burst into a single pause.
  it('pauses once for a burst, not once per error', async () => {
    const workers = fleet(3)
    installRedisThrottleBreaker(workers)

    for (let i = 0; i < 100; i++) workers[i % 3].emitError(UPSTASH_THROTTLE)
    await vi.advanceTimersByTimeAsync(0)

    for (const w of workers) expect(w.pause).toHaveBeenCalledTimes(1)
  })

  it('resumes every worker once the pause elapses', async () => {
    const workers = fleet(3)
    const breaker = installRedisThrottleBreaker(workers, { basePauseMs: 5000 })

    workers[0].emitError(UPSTASH_THROTTLE)
    await vi.advanceTimersByTimeAsync(0)
    expect(breaker.isPaused()).toBe(true)
    for (const w of workers) expect(w.resume).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(5000)

    for (const w of workers) expect(w.resume).toHaveBeenCalledTimes(1)
    expect(breaker.isPaused()).toBe(false)
  })

  it('doubles the pause on each consecutive trip, up to the ceiling', async () => {
    const workers = fleet(1)
    const breaker = installRedisThrottleBreaker(workers, {
      basePauseMs: 1000,
      maxPauseMs: 4000,
      resetAfterMs: 999_999,
    })

    expect(breaker.currentPauseMs()).toBe(1000)

    // Each cycle: trip, wait out the pause, resume -- which escalates.
    const cycle = async () => {
      workers[0].emitError(UPSTASH_THROTTLE)
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(breaker.currentPauseMs())
    }

    await cycle()
    expect(breaker.currentPauseMs()).toBe(2000)
    await cycle()
    expect(breaker.currentPauseMs()).toBe(4000)
    await cycle()
    expect(breaker.currentPauseMs()).toBe(4000) // capped
  })

  it('drops back to the base pause after a clean spell', async () => {
    const workers = fleet(1)
    const breaker = installRedisThrottleBreaker(workers, {
      basePauseMs: 1000,
      maxPauseMs: 60_000,
      resetAfterMs: 10_000,
    })

    workers[0].emitError(UPSTASH_THROTTLE)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(1000)
    expect(breaker.currentPauseMs()).toBe(2000)

    await vi.advanceTimersByTimeAsync(10_000)

    expect(breaker.currentPauseMs()).toBe(1000)
  })

  it('does not reset while throttling continues', async () => {
    const workers = fleet(1)
    const breaker = installRedisThrottleBreaker(workers, {
      basePauseMs: 1000,
      maxPauseMs: 60_000,
      resetAfterMs: 10_000,
    })

    workers[0].emitError(UPSTASH_THROTTLE)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(1000) // resumed, next pause now 2000

    // Throttled again before the reset window elapses.
    await vi.advanceTimersByTimeAsync(5000)
    workers[0].emitError(UPSTASH_THROTTLE)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(2000)

    // The pending reset was cancelled by the second trip, so escalation stands.
    expect(breaker.currentPauseMs()).toBe(4000)
  })

  it('counts throttle replies that arrive while paused', async () => {
    const workers = fleet(1)
    installRedisThrottleBreaker(workers, { basePauseMs: 1000 })

    workers[0].emitError(UPSTASH_THROTTLE)
    await vi.advanceTimersByTimeAsync(0)
    for (let i = 0; i < 5; i++) workers[0].emitError(UPSTASH_THROTTLE)

    await vi.advanceTimersByTimeAsync(1000)

    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('5 further throttle replies'))
  })

  describe('stop()', () => {
    // Without this, a pause timer can fire mid-drain and resume workers that
    // shutdown() is in the middle of closing.
    it('prevents a pending resume from firing', async () => {
      const workers = fleet(2)
      const breaker = installRedisThrottleBreaker(workers, { basePauseMs: 5000 })

      workers[0].emitError(UPSTASH_THROTTLE)
      await vi.advanceTimersByTimeAsync(0)

      breaker.stop()
      await vi.advanceTimersByTimeAsync(60_000)

      for (const w of workers) expect(w.resume).not.toHaveBeenCalled()
    })

    it('detaches its listeners so later errors do not pause anything', async () => {
      const workers = fleet(2)
      const breaker = installRedisThrottleBreaker(workers)

      breaker.stop()
      workers[0].emitError(UPSTASH_THROTTLE)
      await vi.advanceTimersByTimeAsync(0)

      for (const w of workers) expect(w.pause).not.toHaveBeenCalled()
    })

    it('is safe to call twice', () => {
      const breaker = installRedisThrottleBreaker(fleet(1))
      breaker.stop()
      expect(() => breaker.stop()).not.toThrow()
    })
  })

  it('still schedules a resume when a worker fails to pause', async () => {
    const workers = fleet(2)
    workers[0].pause.mockRejectedValue(new Error('pause blew up'))
    const breaker = installRedisThrottleBreaker(workers, { basePauseMs: 1000 })

    workers[0].emitError(UPSTASH_THROTTLE)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(1000)

    // The fleet must not be left permanently paused because one pause() threw.
    expect(breaker.isPaused()).toBe(false)
    expect(workers[1].resume).toHaveBeenCalled()
  })

  it('keeps resuming the rest when one worker throws on resume', async () => {
    const workers = fleet(3)
    workers[1].resume.mockImplementation(() => {
      throw new Error('resume blew up')
    })
    const breaker = installRedisThrottleBreaker(workers, { basePauseMs: 1000 })

    workers[0].emitError(UPSTASH_THROTTLE)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(1000)

    expect(workers[2].resume).toHaveBeenCalled()
    expect(breaker.isPaused()).toBe(false)
  })
})
