import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { WORKER_DRAIN_DELAY } from './worker-options'

const WORKERS_DIR = join(__dirname, '..', 'workers')

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
}

function workerSourceFiles(): string[] {
  return readdirSync(WORKERS_DIR)
    .filter((f) => f.endsWith('.worker.ts') && !f.endsWith('.test.ts'))
    .sort()
}

describe('WORKER_DRAIN_DELAY', () => {
  it('is long enough to meaningfully cut the idle command floor', () => {
    // BullMQ's default is 5s. Anything at or below that is not a reduction,
    // and would silently restore the ~120k commands/day idle floor that put
    // this account over its Upstash allowance twice in 2026.
    expect(WORKER_DRAIN_DELAY).toBeGreaterThan(5)
  })

  it('is bounded, so a worker cannot sit on a dead socket indefinitely', () => {
    // The only cost of a longer block is how long it takes to notice a
    // silently dead connection. Keep it to a minute.
    expect(WORKER_DRAIN_DELAY).toBeLessThanOrEqual(60)
  })
})

describe('worker fleet drainDelay coverage', () => {
  // This is the regression that matters. The constant above does nothing on
  // its own -- it only has an effect where a Worker is actually constructed
  // with it. A new workers/*.worker.ts file added without `drainDelay` would
  // quietly reintroduce a 5-second poll loop for that queue, and nothing
  // about the app's behaviour would look wrong: queues drain, jobs run, and
  // the only symptom is the Upstash bill (or another throttle weeks later).
  const files = workerSourceFiles()

  it('finds the worker source files', () => {
    expect(files.length).toBeGreaterThan(0)
  })

  it.each(files)('%s passes drainDelay to every Worker it constructs', (file) => {
    // Several of these files discuss `new Worker(...)` in their comments --
    // explaining why a given module deliberately does NOT construct one --
    // so counting raw occurrences over-reports. Strip comments first.
    const src = stripComments(readFileSync(join(WORKERS_DIR, file), 'utf8'))
    const workerConstructions = src.match(/new Worker\(/g)?.length ?? 0
    if (workerConstructions === 0) return // queue-only or helper module

    const configured = src.match(/drainDelay:\s*WORKER_DRAIN_DELAY/g)?.length ?? 0
    expect(
      configured,
      `${file} constructs ${workerConstructions} BullMQ Worker(s) but sets ` +
        `drainDelay on ${configured}. Import WORKER_DRAIN_DELAY from ` +
        `@/lib/worker-options and pass it in the options object.`
    ).toBe(workerConstructions)
  })
})
