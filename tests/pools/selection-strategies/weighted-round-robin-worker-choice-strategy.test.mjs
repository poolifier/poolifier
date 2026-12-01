import { randomInt } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { FixedThreadPool } from '../../../lib/index.mjs'
import { FairShareWorkerChoiceStrategy } from '../../../lib/pools/selection-strategies/fair-share-worker-choice-strategy.mjs'
import { InterleavedWeightedRoundRobinWorkerChoiceStrategy } from '../../../lib/pools/selection-strategies/interleaved-weighted-round-robin-worker-choice-strategy.mjs'
import { LeastBusyWorkerChoiceStrategy } from '../../../lib/pools/selection-strategies/least-busy-worker-choice-strategy.mjs'
import { LeastEluWorkerChoiceStrategy } from '../../../lib/pools/selection-strategies/least-elu-worker-choice-strategy.mjs'
import { LeastUsedWorkerChoiceStrategy } from '../../../lib/pools/selection-strategies/least-used-worker-choice-strategy.mjs'
import { RoundRobinWorkerChoiceStrategy } from '../../../lib/pools/selection-strategies/round-robin-worker-choice-strategy.mjs'
import { WeightedRoundRobinWorkerChoiceStrategy } from '../../../lib/pools/selection-strategies/weighted-round-robin-worker-choice-strategy.mjs'

describe('Weighted round robin worker choice strategy test suite', () => {
  const max = 3
  let pool

  beforeAll(() => {
    pool = new FixedThreadPool(
      max,
      './tests/worker-files/thread/testWorker.mjs'
    )
  })

  afterAll(async () => {
    // Skip on CI to avoid afterAll hook timeout
    if (process.env.CI != null) return
    await pool.destroy()
  })

  it('Verify that WRR reset() resets internals', () => {
    const strategy = new WeightedRoundRobinWorkerChoiceStrategy(pool)
    strategy.nextWorkerNodeKey = randomInt(1, 281474976710656)
    strategy.previousWorkerNodeKey = randomInt(1, 281474976710656)
    strategy.workerNodeVirtualTaskRunTime = randomInt(1, 281474976710656)
    expect(strategy.nextWorkerNodeKey).toBeGreaterThan(0)
    expect(strategy.previousWorkerNodeKey).toBeGreaterThan(0)
    expect(strategy.workerNodeVirtualTaskRunTime).toBeGreaterThan(0)
    expect(strategy.reset()).toBe(true)
    expect(strategy.nextWorkerNodeKey).toBe(0)
    expect(strategy.previousWorkerNodeKey).toBe(0)
    expect(strategy.workerNodeVirtualTaskExecutionTime).toBe(0)
  })

  it('Verify that IWRR reset() resets internals', () => {
    const strategy = new InterleavedWeightedRoundRobinWorkerChoiceStrategy(pool)
    strategy.nextWorkerNodeKey = randomInt(1, 281474976710656)
    strategy.previousWorkerNodeKey = randomInt(1, 281474976710656)
    strategy.roundId = randomInt(1, 281474976710656)
    strategy.workerNodeId = randomInt(1, 281474976710656)
    strategy.workerNodeVirtualTaskRunTime = randomInt(1, 281474976710656)
    expect(strategy.nextWorkerNodeKey).toBeGreaterThan(0)
    expect(strategy.previousWorkerNodeKey).toBeGreaterThan(0)
    expect(strategy.roundId).toBeGreaterThan(0)
    expect(strategy.workerNodeId).toBeGreaterThan(0)
    expect(strategy.workerNodeVirtualTaskRunTime).toBeGreaterThan(0)
    expect(strategy.reset()).toBe(true)
    expect(strategy.nextWorkerNodeKey).toBe(0)
    expect(strategy.previousWorkerNodeKey).toBe(0)
    expect(strategy.roundId).toBe(0)
    expect(strategy.workerNodeId).toBe(0)
    expect(strategy.workerNodeVirtualTaskExecutionTime).toBe(0)
  })

  it('Verify that RoundRobin choose() with empty workerNodeKeysSet returns undefined', () => {
    const strategy = new RoundRobinWorkerChoiceStrategy(pool)
    expect(strategy.choose(new Set())).toBe(undefined)
  })

  it('Verify that RoundRobin choose() with single workerNodeKey returns that key if ready', () => {
    const strategy = new RoundRobinWorkerChoiceStrategy(pool)
    expect(strategy.choose(new Set([0]))).toBe(0)
  })

  it('Verify that RoundRobin choose() respects workerNodeKeys affinity', () => {
    const strategy = new RoundRobinWorkerChoiceStrategy(pool)
    const workerNodeKeysSet = new Set([1, 2])
    expect(workerNodeKeysSet.has(strategy.choose(workerNodeKeysSet))).toBe(true)
  })

  it('Verify that LeastUsed choose() with empty workerNodeKeysSet returns undefined', () => {
    const strategy = new LeastUsedWorkerChoiceStrategy(pool)
    expect(strategy.choose(new Set())).toBe(undefined)
  })

  it('Verify that LeastUsed choose() with single workerNodeKey returns that key if ready', () => {
    const strategy = new LeastUsedWorkerChoiceStrategy(pool)
    expect(strategy.choose(new Set([0]))).toBe(0)
  })

  it('Verify that LeastUsed choose() respects workerNodeKeys affinity', () => {
    const strategy = new LeastUsedWorkerChoiceStrategy(pool)
    const workerNodeKeysSet = new Set([1, 2])
    expect(workerNodeKeysSet.has(strategy.choose(workerNodeKeysSet))).toBe(true)
  })

  it('Verify that LeastBusy choose() with empty workerNodeKeysSet returns undefined', () => {
    const strategy = new LeastBusyWorkerChoiceStrategy(pool)
    expect(strategy.choose(new Set())).toBe(undefined)
  })

  it('Verify that LeastBusy choose() with single workerNodeKey returns that key if ready', () => {
    const strategy = new LeastBusyWorkerChoiceStrategy(pool)
    expect(strategy.choose(new Set([0]))).toBe(0)
  })

  it('Verify that LeastElu choose() with empty workerNodeKeysSet returns undefined', () => {
    const strategy = new LeastEluWorkerChoiceStrategy(pool)
    expect(strategy.choose(new Set())).toBe(undefined)
  })

  it('Verify that LeastElu choose() with single workerNodeKey returns that key if ready', () => {
    const strategy = new LeastEluWorkerChoiceStrategy(pool)
    expect(strategy.choose(new Set([0]))).toBe(0)
  })

  it.each([
    ['LeastBusy', LeastBusyWorkerChoiceStrategy, usage => usage.runTime],
    ['LeastElu', LeastEluWorkerChoiceStrategy, usage => usage.elu.active],
  ])(
    'Verify that %s choose() selects the first ready worker with the lowest score within affinity',
    (_name, Strategy, getMeasurement) => {
      const strategy = new Strategy(pool)
      const [, first, second] = pool.workerNodes
      const firstMeasurement = getMeasurement(first.usage)
      const firstWaitTime = first.usage.waitTime
      const secondWaitTime = second.usage.waitTime
      const firstReady = first.info.ready
      // Affinity insertion order must not determine the winner on a tie.
      // eslint-disable-next-line perfectionist/sort-sets
      const workerNodeKeysSet = new Set([2, 1])

      try {
        firstMeasurement.aggregate = 2
        firstWaitTime.aggregate = 2
        secondWaitTime.aggregate = 3
        // The second worker has the lower sum, but the higher maximum.
        expect(strategy.choose(workerNodeKeysSet)).toBe(2)

        delete firstWaitTime.aggregate
        secondWaitTime.aggregate = 1
        expect(strategy.choose(workerNodeKeysSet)).toBe(2)

        secondWaitTime.aggregate = 2
        expect(strategy.choose(workerNodeKeysSet)).toBe(1)

        first.info.ready = false
        expect(strategy.choose(workerNodeKeysSet)).toBe(2)
        expect(strategy.choose(new Set([1]))).toBeUndefined()
      } finally {
        first.info.ready = firstReady
        delete firstMeasurement.aggregate
        delete firstWaitTime.aggregate
        delete secondWaitTime.aggregate
      }
    }
  )

  it('Verify that FairShare choose() with empty workerNodeKeysSet returns undefined', () => {
    const strategy = new FairShareWorkerChoiceStrategy(pool)
    expect(strategy.choose(new Set())).toBe(undefined)
  })

  it('Verify that FairShare choose() with single workerNodeKey returns that key if ready', () => {
    const strategy = new FairShareWorkerChoiceStrategy(pool)
    expect(strategy.choose(new Set([0]))).toBe(0)
  })

  it('Verify that FairShare choose() respects workerNodeKeys affinity', () => {
    const strategy = new FairShareWorkerChoiceStrategy(pool)
    const workerNodeKeysSet = new Set([1, 2])
    expect(workerNodeKeysSet.has(strategy.choose(workerNodeKeysSet))).toBe(true)
  })

  it('Verify that WeightedRoundRobin choose() with empty workerNodeKeysSet returns undefined', () => {
    const strategy = new WeightedRoundRobinWorkerChoiceStrategy(pool)
    expect(strategy.choose(new Set())).toBe(undefined)
  })

  it('Verify that WeightedRoundRobin choose() with single workerNodeKey returns that key if ready', () => {
    const strategy = new WeightedRoundRobinWorkerChoiceStrategy(pool)
    expect(strategy.choose(new Set([0]))).toBe(0)
  })

  it('Verify that WeightedRoundRobin choose() respects workerNodeKeys affinity', () => {
    const strategy = new WeightedRoundRobinWorkerChoiceStrategy(pool)
    const workerNodeKeysSet = new Set([1, 2])
    const result = strategy.choose(workerNodeKeysSet)
    expect(result === undefined || workerNodeKeysSet.has(result)).toBe(true)
  })

  it('Verify that InterleavedWeightedRoundRobin choose() with empty workerNodeKeysSet returns undefined', () => {
    const strategy = new InterleavedWeightedRoundRobinWorkerChoiceStrategy(pool)
    expect(strategy.choose(new Set())).toBe(undefined)
  })

  it('Verify that InterleavedWeightedRoundRobin choose() with single workerNodeKey returns that key if ready', () => {
    const strategy = new InterleavedWeightedRoundRobinWorkerChoiceStrategy(pool)
    expect(strategy.choose(new Set([0]))).toBe(0)
  })

  it('Verify that InterleavedWeightedRoundRobin choose() respects workerNodeKeys affinity', () => {
    const strategy = new InterleavedWeightedRoundRobinWorkerChoiceStrategy(pool)
    const workerNodeKeysSet = new Set([1, 2])
    const result = strategy.choose(workerNodeKeysSet)
    expect(result === undefined || workerNodeKeysSet.has(result)).toBe(true)
  })
})
