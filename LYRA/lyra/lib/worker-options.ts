/**
 * Shared BullMQ Worker tuning for the Railway fleet.
 *
 * ## Why this exists
 *
 * Every idle BullMQ Worker costs Redis commands even with an empty queue.
 * The main loop blocks on `BZPOPMIN <queue>:marker <drainDelay>`; when that
 * times out it loops and issues the command again. So each worker burns
 * roughly `1 / drainDelay` commands per second forever, whether or not any
 * work exists. With BullMQ's default of 5 seconds and seven workers that is
 * a continuous floor of ~1.4 wake-ups/sec, ~120k/day, for an entirely idle
 * fleet.
 *
 * That floor is what put this account over its Upstash allowance twice
 * (5 Nov and 26 Dec 2026), each time ending in
 * `ERR Your database has been temporarily rate-limited`. The circuit breaker
 * in workers/redis-throttle-breaker.ts stops a throttle from amplifying into
 * a self-sustaining storm, but it does not reduce consumption -- only this
 * does.
 *
 * ## Why raising it is safe
 *
 * `drainDelay` is ONLY the timeout on the blocking wait. It is not a poll
 * interval, and it adds no latency to picking up work: enqueueing a job runs
 * `ZADD <queue>:marker` (see bullmq/commands/includes/addBaseMarkerIfNeeded.lua),
 * which wakes the blocked `BZPOPMIN` immediately. Verified against the
 * installed bullmq 5.81.3, not assumed. A job added one second into a
 * 60-second wait is still picked up in that same second.
 *
 * Note also that an idle worker holds exactly ONE blocking fetch, not one
 * per concurrency slot -- the main loop guards the fetch batch on
 * `!this.waiting`. So this floor is per worker, and `concurrency` does not
 * multiply it.
 *
 * ## Why 60 and not higher
 *
 * The cost of a longer block is how long a worker can sit on a silently
 * dead socket before the timeout returns and the connection is re-checked.
 * 60s keeps that bounded while cutting the idle command floor 12x. BullMQ
 * itself caps its *delayed-job* block at 10s for the same reconnection
 * concern (worker.js `maximumBlockTimeout`), which is why this is deliberately
 * a moderate increase rather than the several-minute value the command
 * savings alone would argue for.
 *
 * Not changed here: `stalledInterval` (default 30s) is the other periodic
 * cost, but at 1 scan per 30s it is ~6x cheaper than the default drain loop,
 * and raising it directly delays recovery of jobs orphaned by a crashed
 * worker. Left alone deliberately.
 */
export const WORKER_DRAIN_DELAY = 60
