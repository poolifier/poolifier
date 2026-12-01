// eslint-disable-next-line n/no-unsupported-features/node-builtins
import { createHook, executionAsyncId } from 'node:async_hooks'
import { EventEmitterAsyncResource } from 'node:events'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

import { CircularBuffer } from '../../lib/circular-buffer.mjs'
import {
  DynamicClusterPool,
  DynamicThreadPool,
  FixedClusterPool,
  FixedThreadPool,
  PoolEvents,
  PoolTypes,
  WorkerChoiceStrategies,
  WorkerTypes,
} from '../../lib/index.mjs'
import { WorkerNode } from '../../lib/pools/worker-node.mjs'
import { PriorityQueue } from '../../lib/queues/priority-queue.mjs'
import { defaultBucketSize } from '../../lib/queues/queue-types.mjs'
import { DEFAULT_TASK_NAME } from '../../lib/utils.mjs'
import { waitPoolEvents } from '../test-utils.cjs'

describe('Abstract pool test suite', () => {
  const version = JSON.parse(
    readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../..', 'package.json'),
      'utf8'
    )
  ).version
  const numberOfWorkers = 2
  class StubPoolWithIsMain extends FixedThreadPool {
    isMain () {
      return false
    }
  }

  it('Verify that pool can be created and destroyed', async () => {
    const pool = new FixedThreadPool(
      numberOfWorkers,
      './tests/worker-files/thread/testWorker.mjs'
    )
    expect(pool).toBeInstanceOf(FixedThreadPool)
    await pool.destroy()
  })

  it.each([
    [NaN, 10],
    [10, NaN],
  ])('seeds a replacement from %s and %s', async (first, second) => {
    const pool = new FixedThreadPool(
      3,
      './tests/worker-files/thread/testWorker.mjs',
      { workerChoiceStrategy: WorkerChoiceStrategies.LEAST_BUSY }
    )
    try {
      await waitPoolEvents(pool, PoolEvents.ready, 1)
      const [firstWorker, secondWorker, retiring] = pool.workerNodes
      firstWorker.usage.runTime.aggregate = first
      secondWorker.usage.runTime.aggregate = second
      await retiring.worker.terminate()
      const replacement = pool.workerNodes[2]
      expect(replacement).not.toBe(retiring)
      expect(replacement.usage.runTime.aggregate).toBe(10)
    } finally {
      await pool.destroy()
    }
  })

  it('Verify that pool cannot be created from a non main thread/process', () => {
    expect(
      () =>
        new StubPoolWithIsMain(
          numberOfWorkers,
          './tests/worker-files/thread/testWorker.mjs',
          {
            errorHandler: e => console.error(e),
          }
        )
    ).toThrow(
      new Error(
        'Cannot start a pool from a worker with the same type as the pool'
      )
    )
  })

  it('Verify that pool statuses properties are set', async () => {
    const pool = new FixedThreadPool(
      numberOfWorkers,
      './tests/worker-files/thread/testWorker.mjs'
    )
    expect(pool.started).toBe(true)
    expect(pool.starting).toBe(false)
    expect(pool.destroying).toBe(false)
    await pool.destroy()
    expect(pool.started).toBe(false)
    expect(pool.starting).toBe(false)
    expect(pool.destroying).toBe(false)
  })

  it('Verify that filePath is checked', () => {
    expect(() => new FixedThreadPool(numberOfWorkers)).toThrow(
      new TypeError('The worker file path must be defined')
    )
    expect(() => new FixedThreadPool(numberOfWorkers, 0)).toThrow(
      new TypeError('The worker file path must be a string')
    )
    expect(
      () => new FixedThreadPool(numberOfWorkers, './dummyWorker.ts')
    ).toThrow(new Error("Cannot find the worker file './dummyWorker.ts'"))
  })

  it('Verify that numberOfWorkers is checked', () => {
    expect(
      () =>
        new FixedThreadPool(
          undefined,
          './tests/worker-files/thread/testWorker.mjs'
        )
    ).toThrow(
      new Error(
        'Cannot instantiate a pool without specifying the number of workers'
      )
    )
  })

  it('Verify that a negative number of workers is checked', () => {
    expect(
      () =>
        new FixedClusterPool(-1, './tests/worker-files/cluster/testWorker.mjs')
    ).toThrow(
      new RangeError(
        'Cannot instantiate a pool with a negative number of workers'
      )
    )
  })

  it('Verify that a non integer number of workers is checked', () => {
    expect(
      () =>
        new FixedThreadPool(0.25, './tests/worker-files/thread/testWorker.mjs')
    ).toThrow(
      new TypeError(
        'Cannot instantiate a pool with a non safe integer number of workers'
      )
    )
  })

  it('Verify that pool arguments number and pool type are checked', () => {
    expect(
      () =>
        new FixedThreadPool(
          numberOfWorkers,
          './tests/worker-files/thread/testWorker.mjs',
          undefined,
          numberOfWorkers * 2
        )
    ).toThrow(
      new Error(
        'Cannot instantiate a fixed pool with a maximum number of workers defined at initialization'
      )
    )
  })

  it('Verify that dynamic pool sizing is checked', () => {
    expect(
      () =>
        new DynamicClusterPool(
          1,
          undefined,
          './tests/worker-files/cluster/testWorker.mjs'
        )
    ).toThrow(
      new TypeError(
        'Cannot instantiate a dynamic pool without specifying the maximum pool size'
      )
    )
    expect(
      () =>
        new DynamicThreadPool(
          1.5,
          1,
          './tests/worker-files/thread/testWorker.mjs'
        )
    ).toThrow(
      new TypeError(
        'Cannot instantiate a pool with a non safe integer number of workers'
      )
    )
    expect(
      () =>
        new DynamicClusterPool(
          0,
          0.5,
          './tests/worker-files/cluster/testWorker.mjs'
        )
    ).toThrow(
      new TypeError(
        'Cannot instantiate a dynamic pool with a non safe integer maximum pool size'
      )
    )
    expect(
      () =>
        new DynamicThreadPool(
          2,
          1,
          './tests/worker-files/thread/testWorker.mjs'
        )
    ).toThrow(
      new RangeError(
        'Cannot instantiate a dynamic pool with a maximum pool size inferior to the minimum pool size'
      )
    )
    expect(
      () =>
        new DynamicThreadPool(
          0,
          0,
          './tests/worker-files/thread/testWorker.mjs'
        )
    ).toThrow(
      new RangeError(
        'Cannot instantiate a dynamic pool with a maximum pool size equal to zero'
      )
    )
  })

  it.each([
    [
      'cluster',
      DynamicClusterPool,
      './tests/worker-files/cluster/testWorker.mjs',
    ],
    ['thread', DynamicThreadPool, './tests/worker-files/thread/testWorker.mjs'],
  ])('rejects equal bounds before %s pool setup', (_, Pool, workerFile) => {
    class CustomPool extends Pool {
      setupHook () {
        throw new Error('Invalid bounds reached pool setup')
      }
    }
    expect(() => new CustomPool(1, 1, workerFile)).toThrow(
      new RangeError(
        'Cannot instantiate a dynamic pool with a minimum pool size equal to the maximum pool size. Use a fixed pool instead'
      )
    )
  })

  it('rejects equal bounds through a reflective dynamic pool wrapper', () => {
    class WrappedPool {
      constructor (...args) {
        return Reflect.construct(DynamicThreadPool, args, new.target)
      }

      setupHook () {
        throw new Error('Invalid bounds reached reflective pool setup')
      }
    }
    Object.setPrototypeOf(WrappedPool.prototype, DynamicThreadPool.prototype)
    const workerFile = './tests/worker-files/thread/testWorker.mjs'
    expect(
      () => new WrappedPool(1, 1, workerFile, { startWorkers: false })
    ).toThrow(
      new RangeError(
        'Cannot instantiate a dynamic pool with a minimum pool size equal to the maximum pool size. Use a fixed pool instead'
      )
    )
  })

  it('checks the execution context before dynamic bounds', () => {
    class CustomPool extends DynamicThreadPool {
      isMain () {
        return false
      }
    }
    const workerFile = './tests/worker-files/thread/testWorker.mjs'
    expect(() => new CustomPool(1, 1, workerFile)).toThrow(
      new Error(
        'Cannot start a pool from a worker with the same type as the pool'
      )
    )
  })

  it('checks pool options before dynamic bounds', () => {
    const workerFile = './tests/worker-files/thread/testWorker.mjs'
    expect(() => new DynamicThreadPool(1, 1, workerFile, null)).toThrow(
      new TypeError('Invalid pool options: must be a plain object')
    )
  })

  it('rejects a missing dynamic maximum even when a subclass reports fixed', () => {
    class CustomPool extends DynamicThreadPool {
      get type () {
        return PoolTypes.fixed
      }

      setupHook () {
        throw new Error('Invalid bounds reached pool setup')
      }
    }
    const workerFile = './tests/worker-files/thread/testWorker.mjs'
    expect(() => new CustomPool(1, undefined, workerFile)).toThrow(
      new TypeError(
        'Cannot instantiate a dynamic pool without specifying the maximum pool size'
      )
    )
  })

  it('does not apply dynamic bounds to a fixed constructor with a custom type', () => {
    class CustomPool extends FixedThreadPool {
      get type () {
        return PoolTypes.dynamic
      }
    }
    const pool = new CustomPool(
      1,
      './tests/worker-files/thread/testWorker.mjs',
      { startWorkers: false },
      1
    )
    expect(pool.info.maxSize).toBe(1)
  })

  it('Verify that pool options are checked', async () => {
    let pool = new FixedThreadPool(
      numberOfWorkers,
      './tests/worker-files/thread/testWorker.mjs'
    )
    expect(pool.emitter).toBeInstanceOf(EventEmitterAsyncResource)
    expect(pool.emitter.eventNames()).toStrictEqual([])
    expect(pool.opts).toStrictEqual({
      enableEvents: true,
      enableTasksQueue: false,
      restartWorkerOnError: true,
      startWorkers: true,
      workerChoiceStrategy: WorkerChoiceStrategies.LEAST_USED,
    })
    for (const [, workerChoiceStrategy] of pool.workerChoiceStrategiesContext
      .workerChoiceStrategies) {
      expect(workerChoiceStrategy.opts).toStrictEqual({
        elu: { median: false },
        runTime: { median: false },
        waitTime: { median: false },
        weights: expect.objectContaining({
          0: expect.any(Number),
          [pool.info.maxSize - 1]: expect.any(Number),
        }),
      })
    }
    await pool.destroy()
    const testHandler = () => console.info('test handler executed')
    pool = new FixedThreadPool(
      numberOfWorkers,
      './tests/worker-files/thread/testWorker.mjs',
      {
        enableEvents: false,
        enableTasksQueue: true,
        errorHandler: testHandler,
        exitHandler: testHandler,
        messageHandler: testHandler,
        onlineHandler: testHandler,
        restartWorkerOnError: false,
        tasksQueueOptions: { concurrency: 2 },
        workerChoiceStrategy: WorkerChoiceStrategies.LEAST_USED,
        workerChoiceStrategyOptions: {
          runTime: { median: true },
          weights: { 0: 300, 1: 200 },
        },
      }
    )
    expect(pool.emitter).toBeUndefined()
    expect(pool.opts).toStrictEqual({
      enableEvents: false,
      enableTasksQueue: true,
      errorHandler: testHandler,
      exitHandler: testHandler,
      messageHandler: testHandler,
      onlineHandler: testHandler,
      restartWorkerOnError: false,
      startWorkers: true,
      tasksQueueOptions: {
        agingFactor: 0.001,
        concurrency: 2,
        loadExponent: 0.6666666666666666,
        size: numberOfWorkers ** 2,
        tasksFinishedTimeout: 2000,
        tasksStealingOnBackPressure: true,
        tasksStealingRatio: 0.6,
        taskStealing: true,
      },
      workerChoiceStrategy: WorkerChoiceStrategies.LEAST_USED,
      workerChoiceStrategyOptions: {
        runTime: { median: true },
        weights: { 0: 300, 1: 200 },
      },
    })
    for (const [, workerChoiceStrategy] of pool.workerChoiceStrategiesContext
      .workerChoiceStrategies) {
      expect(workerChoiceStrategy.opts).toStrictEqual({
        elu: { median: false },
        runTime: { median: true },
        waitTime: { median: false },
        weights: { 0: 300, 1: 200 },
      })
    }
    await pool.destroy()
  })

  it('Verify that pool options are validated', () => {
    expect(
      () =>
        new FixedThreadPool(
          numberOfWorkers,
          './tests/worker-files/thread/testWorker.mjs',
          {
            workerChoiceStrategy: 'invalidStrategy',
          }
        )
    ).toThrow(new Error("Invalid worker choice strategy 'invalidStrategy'"))
    expect(
      () =>
        new FixedThreadPool(
          numberOfWorkers,
          './tests/worker-files/thread/testWorker.mjs',
          {
            workerChoiceStrategyOptions: { weights: {} },
          }
        )
    ).toThrow(
      new Error(
        'Invalid worker choice strategy options: must have a weight for each worker node'
      )
    )
    expect(
      () =>
        new FixedThreadPool(
          numberOfWorkers,
          './tests/worker-files/thread/testWorker.mjs',
          {
            workerChoiceStrategyOptions: { measurement: 'invalidMeasurement' },
          }
        )
    ).toThrow(
      new Error(
        "Invalid worker choice strategy options: invalid measurement 'invalidMeasurement'"
      )
    )
    expect(
      () =>
        new FixedThreadPool(
          numberOfWorkers,
          './tests/worker-files/thread/testWorker.mjs',
          {
            enableTasksQueue: true,
            tasksQueueOptions: 'invalidTasksQueueOptions',
          }
        )
    ).toThrow(
      new TypeError('Invalid tasks queue options: must be a plain object')
    )
    expect(
      () =>
        new FixedThreadPool(
          numberOfWorkers,
          './tests/worker-files/thread/testWorker.mjs',
          {
            enableTasksQueue: true,
            tasksQueueOptions: { concurrency: 0 },
          }
        )
    ).toThrow(
      new RangeError(
        'Invalid worker node tasks concurrency: 0 is a negative integer or zero'
      )
    )
    expect(
      () =>
        new FixedThreadPool(
          numberOfWorkers,
          './tests/worker-files/thread/testWorker.mjs',
          {
            enableTasksQueue: true,
            tasksQueueOptions: { concurrency: -1 },
          }
        )
    ).toThrow(
      new RangeError(
        'Invalid worker node tasks concurrency: -1 is a negative integer or zero'
      )
    )
    expect(
      () =>
        new FixedThreadPool(
          numberOfWorkers,
          './tests/worker-files/thread/testWorker.mjs',
          {
            enableTasksQueue: true,
            tasksQueueOptions: { concurrency: 0.2 },
          }
        )
    ).toThrow(
      new TypeError('Invalid worker node tasks concurrency: must be an integer')
    )
    expect(
      () =>
        new FixedThreadPool(
          numberOfWorkers,
          './tests/worker-files/thread/testWorker.mjs',
          {
            enableTasksQueue: true,
            tasksQueueOptions: { size: 0 },
          }
        )
    ).toThrow(
      new RangeError(
        'Invalid worker node tasks queue size: 0 is a negative integer or zero'
      )
    )
    expect(
      () =>
        new FixedThreadPool(
          numberOfWorkers,
          './tests/worker-files/thread/testWorker.mjs',
          {
            enableTasksQueue: true,
            tasksQueueOptions: { size: -1 },
          }
        )
    ).toThrow(
      new RangeError(
        'Invalid worker node tasks queue size: -1 is a negative integer or zero'
      )
    )
    expect(
      () =>
        new FixedThreadPool(
          numberOfWorkers,
          './tests/worker-files/thread/testWorker.mjs',
          {
            enableTasksQueue: true,
            tasksQueueOptions: { size: 0.2 },
          }
        )
    ).toThrow(
      new TypeError('Invalid worker node tasks queue size: must be an integer')
    )
    expect(
      () =>
        new FixedThreadPool(
          numberOfWorkers,
          './tests/worker-files/thread/testWorker.mjs',
          {
            enableTasksQueue: true,
            tasksQueueOptions: { tasksStealingRatio: '' },
          }
        )
    ).toThrow(
      new TypeError(
        'Invalid worker node tasks stealing ratio: must be a number'
      )
    )
    expect(
      () =>
        new FixedThreadPool(
          numberOfWorkers,
          './tests/worker-files/thread/testWorker.mjs',
          {
            enableTasksQueue: true,
            tasksQueueOptions: { tasksStealingRatio: 1.1 },
          }
        )
    ).toThrow(
      new RangeError(
        'Invalid worker node tasks stealing ratio: must be between 0 and 1'
      )
    )
    expect(
      () =>
        new FixedThreadPool(
          numberOfWorkers,
          './tests/worker-files/thread/testWorker.mjs',
          {
            enableTasksQueue: true,
            tasksQueueOptions: { agingFactor: '' },
          }
        )
    ).toThrow(
      new TypeError(
        'Invalid worker node tasks queue aging factor: must be a number'
      )
    )
    expect(
      () =>
        new FixedThreadPool(
          numberOfWorkers,
          './tests/worker-files/thread/testWorker.mjs',
          {
            enableTasksQueue: true,
            tasksQueueOptions: { agingFactor: -1 },
          }
        )
    ).toThrow(
      new RangeError(
        'Invalid worker node tasks queue aging factor: must be greater than or equal to 0'
      )
    )
    expect(
      () =>
        new FixedThreadPool(
          numberOfWorkers,
          './tests/worker-files/thread/testWorker.mjs',
          {
            enableTasksQueue: true,
            tasksQueueOptions: { loadExponent: '' },
          }
        )
    ).toThrow(
      new TypeError(
        'Invalid worker node tasks queue load exponent: must be a number'
      )
    )
    expect(
      () =>
        new FixedThreadPool(
          numberOfWorkers,
          './tests/worker-files/thread/testWorker.mjs',
          {
            enableTasksQueue: true,
            tasksQueueOptions: { loadExponent: 0 },
          }
        )
    ).toThrow(
      new RangeError(
        'Invalid worker node tasks queue load exponent: must be greater than 0'
      )
    )
    expect(
      () =>
        new FixedThreadPool(
          numberOfWorkers,
          './tests/worker-files/thread/testWorker.mjs',
          {
            enableTasksQueue: true,
            tasksQueueOptions: { loadExponent: -1 },
          }
        )
    ).toThrow(
      new RangeError(
        'Invalid worker node tasks queue load exponent: must be greater than 0'
      )
    )
  })

  it('Verify that pool worker choice strategy options can be set', async () => {
    const pool = new FixedThreadPool(
      numberOfWorkers,
      './tests/worker-files/thread/testWorker.mjs',
      { workerChoiceStrategy: WorkerChoiceStrategies.FAIR_SHARE }
    )
    expect(pool.opts.workerChoiceStrategyOptions).toBeUndefined()
    for (const [, workerChoiceStrategy] of pool.workerChoiceStrategiesContext
      .workerChoiceStrategies) {
      expect(workerChoiceStrategy.opts).toStrictEqual({
        elu: { median: false },
        runTime: { median: false },
        waitTime: { median: false },
        weights: expect.objectContaining({
          0: expect.any(Number),
          [pool.info.maxSize - 1]: expect.any(Number),
        }),
      })
    }
    expect(
      pool.workerChoiceStrategiesContext.getTaskStatisticsRequirements()
    ).toStrictEqual({
      elu: {
        aggregate: true,
        average: true,
        median: false,
      },
      runTime: {
        aggregate: true,
        average: true,
        median: false,
      },
      waitTime: {
        aggregate: true,
        average: true,
        median: false,
      },
    })
    pool.setWorkerChoiceStrategyOptions({
      elu: { median: true },
      runTime: { median: true },
    })
    expect(pool.opts.workerChoiceStrategyOptions).toStrictEqual({
      elu: { median: true },
      runTime: { median: true },
    })
    for (const [, workerChoiceStrategy] of pool.workerChoiceStrategiesContext
      .workerChoiceStrategies) {
      expect(workerChoiceStrategy.opts).toStrictEqual({
        elu: { median: true },
        runTime: { median: true },
        waitTime: { median: false },
        weights: expect.objectContaining({
          0: expect.any(Number),
          [pool.info.maxSize - 1]: expect.any(Number),
        }),
      })
    }
    expect(
      pool.workerChoiceStrategiesContext.getTaskStatisticsRequirements()
    ).toStrictEqual({
      elu: {
        aggregate: true,
        average: false,
        median: true,
      },
      runTime: {
        aggregate: true,
        average: false,
        median: true,
      },
      waitTime: {
        aggregate: true,
        average: true,
        median: false,
      },
    })
    pool.setWorkerChoiceStrategyOptions({
      elu: { median: false },
      runTime: { median: false },
    })
    expect(pool.opts.workerChoiceStrategyOptions).toStrictEqual({
      elu: { median: false },
      runTime: { median: false },
    })
    for (const [, workerChoiceStrategy] of pool.workerChoiceStrategiesContext
      .workerChoiceStrategies) {
      expect(workerChoiceStrategy.opts).toStrictEqual({
        elu: { median: false },
        runTime: { median: false },
        waitTime: { median: false },
        weights: expect.objectContaining({
          0: expect.any(Number),
          [pool.info.maxSize - 1]: expect.any(Number),
        }),
      })
    }
    expect(
      pool.workerChoiceStrategiesContext.getTaskStatisticsRequirements()
    ).toStrictEqual({
      elu: {
        aggregate: true,
        average: true,
        median: false,
      },
      runTime: {
        aggregate: true,
        average: true,
        median: false,
      },
      waitTime: {
        aggregate: true,
        average: true,
        median: false,
      },
    })
    expect(() =>
      pool.setWorkerChoiceStrategyOptions('invalidWorkerChoiceStrategyOptions')
    ).toThrow(
      new TypeError(
        'Invalid worker choice strategy options: must be a plain object'
      )
    )
    expect(() => pool.setWorkerChoiceStrategyOptions({ weights: {} })).toThrow(
      new Error(
        'Invalid worker choice strategy options: must have a weight for each worker node'
      )
    )
    expect(() =>
      pool.setWorkerChoiceStrategyOptions({
        measurement: 'invalidMeasurement',
      })
    ).toThrow(
      new Error(
        "Invalid worker choice strategy options: invalid measurement 'invalidMeasurement'"
      )
    )
    await pool.destroy()
  })

  it('Verify that pool tasks queue can be enabled/disabled', async () => {
    const pool = new FixedThreadPool(
      numberOfWorkers,
      './tests/worker-files/thread/testWorker.mjs'
    )
    expect(pool.opts.enableTasksQueue).toBe(false)
    expect(pool.opts.tasksQueueOptions).toBeUndefined()
    pool.enableTasksQueue(true)
    expect(pool.opts.enableTasksQueue).toBe(true)
    expect(pool.opts.tasksQueueOptions).toStrictEqual({
      agingFactor: 0.001,
      concurrency: 1,
      loadExponent: 0.6666666666666666,
      size: numberOfWorkers ** 2,
      tasksFinishedTimeout: 2000,
      tasksStealingOnBackPressure: true,
      tasksStealingRatio: 0.6,
      taskStealing: true,
    })
    pool.enableTasksQueue(true, { concurrency: 2 })
    expect(pool.opts.enableTasksQueue).toBe(true)
    expect(pool.opts.tasksQueueOptions).toStrictEqual({
      agingFactor: 0.001,
      concurrency: 2,
      loadExponent: 0.6666666666666666,
      size: numberOfWorkers ** 2,
      tasksFinishedTimeout: 2000,
      tasksStealingOnBackPressure: true,
      tasksStealingRatio: 0.6,
      taskStealing: true,
    })
    pool.enableTasksQueue(false)
    expect(pool.opts.enableTasksQueue).toBe(false)
    expect(pool.opts.tasksQueueOptions).toBeUndefined()
    await pool.destroy()
  })

  it('Verify that pool tasks queue options can be set', async () => {
    const pool = new FixedThreadPool(
      numberOfWorkers,
      './tests/worker-files/thread/testWorker.mjs',
      { enableTasksQueue: true }
    )
    expect(pool.opts.tasksQueueOptions).toStrictEqual({
      agingFactor: 0.001,
      concurrency: 1,
      loadExponent: 0.6666666666666666,
      size: numberOfWorkers ** 2,
      tasksFinishedTimeout: 2000,
      tasksStealingOnBackPressure: true,
      tasksStealingRatio: 0.6,
      taskStealing: true,
    })
    for (const workerNode of pool.workerNodes) {
      expect(workerNode.tasksQueueBackPressureSize).toBe(
        pool.opts.tasksQueueOptions.size
      )
    }
    pool.setTasksQueueOptions({
      concurrency: 2,
      size: 2,
      tasksFinishedTimeout: 3000,
      tasksStealingOnBackPressure: false,
      tasksStealingRatio: 0.5,
      taskStealing: false,
    })
    expect(pool.opts.tasksQueueOptions).toStrictEqual({
      agingFactor: 0.001,
      concurrency: 2,
      loadExponent: 0.6666666666666666,
      size: 2,
      tasksFinishedTimeout: 3000,
      tasksStealingOnBackPressure: false,
      tasksStealingRatio: 0.5,
      taskStealing: false,
    })
    for (const workerNode of pool.workerNodes) {
      expect(workerNode.tasksQueueBackPressureSize).toBe(
        pool.opts.tasksQueueOptions.size
      )
    }
    pool.setTasksQueueOptions({
      concurrency: 1,
      tasksStealingOnBackPressure: true,
      taskStealing: true,
    })
    expect(pool.opts.tasksQueueOptions).toStrictEqual({
      agingFactor: 0.001,
      concurrency: 1,
      loadExponent: 0.6666666666666666,
      size: 2,
      tasksFinishedTimeout: 3000,
      tasksStealingOnBackPressure: true,
      tasksStealingRatio: 0.5,
      taskStealing: true,
    })
    for (const workerNode of pool.workerNodes) {
      expect(workerNode.tasksQueueBackPressureSize).toBe(
        pool.opts.tasksQueueOptions.size
      )
    }
    expect(() => pool.setTasksQueueOptions('invalidTasksQueueOptions')).toThrow(
      new TypeError('Invalid tasks queue options: must be a plain object')
    )
    expect(() => pool.setTasksQueueOptions({ concurrency: 0 })).toThrow(
      new RangeError(
        'Invalid worker node tasks concurrency: 0 is a negative integer or zero'
      )
    )
    expect(() => pool.setTasksQueueOptions({ concurrency: -1 })).toThrow(
      new RangeError(
        'Invalid worker node tasks concurrency: -1 is a negative integer or zero'
      )
    )
    expect(() => pool.setTasksQueueOptions({ concurrency: 0.2 })).toThrow(
      new TypeError('Invalid worker node tasks concurrency: must be an integer')
    )
    expect(() => pool.setTasksQueueOptions({ size: 0 })).toThrow(
      new RangeError(
        'Invalid worker node tasks queue size: 0 is a negative integer or zero'
      )
    )
    let invalidQueueOptionsError
    try {
      pool.setTasksQueueOptions({ agingFactor: '', size: 0 })
    } catch (error) {
      invalidQueueOptionsError = error
    }
    expect(invalidQueueOptionsError).toBeInstanceOf(RangeError)
    expect(invalidQueueOptionsError.message).toBe(
      'Invalid worker node tasks queue size: 0 is a negative integer or zero'
    )
    expect(() => pool.setTasksQueueOptions({ size: -1 })).toThrow(
      new RangeError(
        'Invalid worker node tasks queue size: -1 is a negative integer or zero'
      )
    )
    expect(() => pool.setTasksQueueOptions({ size: 0.2 })).toThrow(
      new TypeError('Invalid worker node tasks queue size: must be an integer')
    )
    expect(() => pool.setTasksQueueOptions({ tasksStealingRatio: '' })).toThrow(
      new TypeError(
        'Invalid worker node tasks stealing ratio: must be a number'
      )
    )
    expect(() =>
      pool.setTasksQueueOptions({ tasksStealingRatio: 1.1 })
    ).toThrow(
      new RangeError(
        'Invalid worker node tasks stealing ratio: must be between 0 and 1'
      )
    )
    expect(() => pool.setTasksQueueOptions({ agingFactor: '' })).toThrow(
      new TypeError(
        'Invalid worker node tasks queue aging factor: must be a number'
      )
    )
    expect(() => pool.setTasksQueueOptions({ agingFactor: -1 })).toThrow(
      new RangeError(
        'Invalid worker node tasks queue aging factor: must be greater than or equal to 0'
      )
    )
    expect(() => pool.setTasksQueueOptions({ loadExponent: '' })).toThrow(
      new TypeError(
        'Invalid worker node tasks queue load exponent: must be a number'
      )
    )
    expect(() => pool.setTasksQueueOptions({ loadExponent: 0 })).toThrow(
      new RangeError(
        'Invalid worker node tasks queue load exponent: must be greater than 0'
      )
    )
    expect(() => pool.setTasksQueueOptions({ loadExponent: -1 })).toThrow(
      new RangeError(
        'Invalid worker node tasks queue load exponent: must be greater than 0'
      )
    )
    await pool.destroy()
  })

  it('Verify that pool info is set', async () => {
    let pool = new FixedThreadPool(
      numberOfWorkers,
      './tests/worker-files/thread/testWorker.mjs'
    )
    expect(pool.info).toStrictEqual({
      busyWorkerNodes: 0,
      defaultStrategy: WorkerChoiceStrategies.LEAST_USED,
      executedTasks: 0,
      executingTasks: 0,
      failedTasks: 0,
      idleWorkerNodes: numberOfWorkers,
      maxSize: numberOfWorkers,
      minSize: numberOfWorkers,
      ready: true,
      started: true,
      strategyRetries: 0,
      type: PoolTypes.fixed,
      version,
      worker: WorkerTypes.thread,
      workerNodes: numberOfWorkers,
    })
    await pool.destroy()
    pool = new DynamicClusterPool(
      Math.floor(numberOfWorkers / 2),
      numberOfWorkers,
      './tests/worker-files/cluster/testWorker.mjs'
    )
    expect(pool.info).toStrictEqual({
      busyWorkerNodes: 0,
      defaultStrategy: WorkerChoiceStrategies.LEAST_USED,
      dynamicWorkerNodes: 0,
      executedTasks: 0,
      executingTasks: 0,
      failedTasks: 0,
      idleWorkerNodes: Math.floor(numberOfWorkers / 2),
      maxSize: numberOfWorkers,
      minSize: Math.floor(numberOfWorkers / 2),
      ready: true,
      started: true,
      strategyRetries: 0,
      type: PoolTypes.dynamic,
      version,
      worker: WorkerTypes.cluster,
      workerNodes: Math.floor(numberOfWorkers / 2),
    })
    await pool.destroy()
  })

  it('Verify that pool worker tasks usage are initialized', async () => {
    const pool = new FixedClusterPool(
      numberOfWorkers,
      './tests/worker-files/cluster/testWorker.mjs'
    )
    for (const workerNode of pool.workerNodes) {
      expect(workerNode).toBeInstanceOf(WorkerNode)
      expect(workerNode.usage).toStrictEqual({
        elu: {
          active: {
            history: expect.any(CircularBuffer),
          },
          idle: {
            history: expect.any(CircularBuffer),
          },
        },
        runTime: {
          history: expect.any(CircularBuffer),
        },
        tasks: {
          executed: 0,
          executing: 0,
          failed: 0,
          maxQueued: 0,
          queued: 0,
          sequentiallyStolen: 0,
          stolen: 0,
        },
        waitTime: {
          history: expect.any(CircularBuffer),
        },
      })
    }
    await pool.destroy()
  })

  it('Verify that pool worker tasks queue are initialized', async () => {
    let pool = new FixedClusterPool(
      numberOfWorkers,
      './tests/worker-files/cluster/testWorker.mjs'
    )
    for (const workerNode of pool.workerNodes) {
      expect(workerNode).toBeInstanceOf(WorkerNode)
      expect(workerNode.tasksQueue).toBeInstanceOf(PriorityQueue)
      expect(workerNode.tasksQueue.size).toBe(0)
      expect(workerNode.tasksQueue.maxSize).toBe(0)
      expect(workerNode.tasksQueue.bucketSize).toBe(defaultBucketSize)
      expect(workerNode.tasksQueue.enablePriority).toBe(false)
    }
    await pool.destroy()
    pool = new DynamicThreadPool(
      Math.floor(numberOfWorkers / 2),
      numberOfWorkers,
      './tests/worker-files/thread/testWorker.mjs'
    )
    for (const workerNode of pool.workerNodes) {
      expect(workerNode).toBeInstanceOf(WorkerNode)
      expect(workerNode.tasksQueue).toBeInstanceOf(PriorityQueue)
      expect(workerNode.tasksQueue.size).toBe(0)
      expect(workerNode.tasksQueue.maxSize).toBe(0)
      expect(workerNode.tasksQueue.bucketSize).toBe(defaultBucketSize)
      expect(workerNode.tasksQueue.enablePriority).toBe(false)
    }
    await pool.destroy()
  })

  it('Verify that pool worker info are initialized', async () => {
    let pool = new FixedClusterPool(
      numberOfWorkers,
      './tests/worker-files/cluster/testWorker.mjs'
    )
    for (const workerNode of pool.workerNodes) {
      expect(workerNode).toBeInstanceOf(WorkerNode)
      expect(workerNode.info).toStrictEqual({
        backPressure: false,
        backPressureStealing: false,
        continuousStealing: false,
        dynamic: false,
        id: expect.any(Number),
        queuedTaskAbortion: false,
        ready: true,
        stealing: false,
        stolen: false,
        type: WorkerTypes.cluster,
      })
    }
    await pool.destroy()
    pool = new DynamicThreadPool(
      Math.floor(numberOfWorkers / 2),
      numberOfWorkers,
      './tests/worker-files/thread/testWorker.mjs'
    )
    for (const workerNode of pool.workerNodes) {
      expect(workerNode).toBeInstanceOf(WorkerNode)
      expect(workerNode.info).toStrictEqual({
        backPressure: false,
        backPressureStealing: false,
        continuousStealing: false,
        dynamic: false,
        id: expect.any(Number),
        queuedTaskAbortion: false,
        ready: true,
        stealing: false,
        stolen: false,
        type: WorkerTypes.thread,
      })
    }
    await pool.destroy()
  })

  it('Verify that pool statuses are checked at start or destroy', async () => {
    const pool = new FixedThreadPool(
      numberOfWorkers,
      './tests/worker-files/thread/testWorker.mjs'
    )
    expect(pool.info.started).toBe(true)
    expect(pool.info.ready).toBe(true)
    expect(() => pool.start()).toThrow(
      new Error('Cannot start an already started pool')
    )
    await pool.destroy()
    expect(pool.info.started).toBe(false)
    expect(pool.info.ready).toBe(false)
    await expect(pool.destroy()).rejects.toThrow(
      new Error('Cannot destroy an already destroyed pool')
    )
  })

  it('Verify that pool can be started after initialization', async () => {
    const pool = new FixedClusterPool(
      numberOfWorkers,
      './tests/worker-files/cluster/testWorker.mjs',
      {
        startWorkers: false,
      }
    )
    expect(pool.info.started).toBe(false)
    expect(pool.info.ready).toBe(false)
    expect(pool.workerNodes).toStrictEqual([])
    expect(pool.readyEventEmitted).toBe(false)
    expect(pool.busyEventEmitted).toBe(false)
    expect(pool.backPressureEventEmitted).toBe(false)
    pool.start()
    expect(pool.info.started).toBe(true)
    expect(pool.info.ready).toBe(true)
    await waitPoolEvents(pool, PoolEvents.ready, 1)
    expect(pool.readyEventEmitted).toBe(true)
    expect(pool.busyEventEmitted).toBe(false)
    expect(pool.backPressureEventEmitted).toBe(false)
    expect(pool.workerNodes.length).toBe(numberOfWorkers)
    for (const workerNode of pool.workerNodes) {
      expect(workerNode).toBeInstanceOf(WorkerNode)
    }
    await pool.destroy()
  })

  it('Verify that pool execute() arguments are checked', async () => {
    const pool = new FixedClusterPool(
      numberOfWorkers,
      './tests/worker-files/cluster/testWorker.mjs'
    )
    await expect(pool.execute(undefined, 0)).rejects.toThrow(
      new TypeError('name argument must be a string')
    )
    await expect(pool.execute(undefined, '')).rejects.toThrow(
      new TypeError('name argument must not be an empty string')
    )
    await expect(pool.execute(undefined, undefined, {})).rejects.toThrow(
      new TypeError('abortSignal argument must be an AbortSignal')
    )
    await expect(
      pool.execute(undefined, undefined, new AbortController().signal, {})
    ).rejects.toThrow(new TypeError('transferList argument must be an array'))
    await expect(pool.execute(undefined, 'unknown')).rejects.toThrow(
      new Error("Task function 'unknown' not found")
    )
    await pool.destroy()
    await expect(pool.execute()).rejects.toThrow(
      new Error('Cannot execute a task on not started pool')
    )
  })

  it('Verify that pool worker tasks usage are computed', async () => {
    const pool = new FixedClusterPool(
      numberOfWorkers,
      './tests/worker-files/cluster/testWorker.mjs'
    )
    const promises = new Set()
    const maxMultiplier = 2
    for (let i = 0; i < numberOfWorkers * maxMultiplier; i++) {
      promises.add(pool.execute())
    }
    for (const workerNode of pool.workerNodes) {
      expect(workerNode.usage).toStrictEqual({
        elu: {
          active: {
            history: expect.any(CircularBuffer),
          },
          idle: {
            history: expect.any(CircularBuffer),
          },
        },
        runTime: {
          history: expect.any(CircularBuffer),
        },
        tasks: {
          executed: 0,
          executing: maxMultiplier,
          failed: 0,
          maxQueued: 0,
          queued: 0,
          sequentiallyStolen: 0,
          stolen: 0,
        },
        waitTime: {
          history: expect.any(CircularBuffer),
        },
      })
    }
    await Promise.all(promises)
    for (const workerNode of pool.workerNodes) {
      expect(workerNode.usage).toStrictEqual({
        elu: {
          active: {
            history: expect.any(CircularBuffer),
          },
          idle: {
            history: expect.any(CircularBuffer),
          },
        },
        runTime: {
          history: expect.any(CircularBuffer),
        },
        tasks: {
          executed: maxMultiplier,
          executing: 0,
          failed: 0,
          maxQueued: 0,
          queued: 0,
          sequentiallyStolen: 0,
          stolen: 0,
        },
        waitTime: {
          history: expect.any(CircularBuffer),
        },
      })
    }
    await pool.destroy()
  })

  it("Verify that pool worker tasks usage aren't reset at worker choice strategy change", async () => {
    const pool = new DynamicThreadPool(
      Math.floor(numberOfWorkers / 2),
      numberOfWorkers,
      './tests/worker-files/thread/testWorker.mjs'
    )
    const promises = new Set()
    const maxMultiplier = 2
    for (let i = 0; i < numberOfWorkers * maxMultiplier; i++) {
      promises.add(pool.execute())
    }
    await Promise.all(promises)
    for (const workerNode of pool.workerNodes) {
      expect(workerNode.usage).toStrictEqual({
        elu: {
          active: {
            history: expect.any(CircularBuffer),
          },
          idle: {
            history: expect.any(CircularBuffer),
          },
        },
        runTime: {
          history: expect.any(CircularBuffer),
        },
        tasks: {
          executed: expect.any(Number),
          executing: 0,
          failed: 0,
          maxQueued: 0,
          queued: 0,
          sequentiallyStolen: 0,
          stolen: 0,
        },
        waitTime: {
          history: expect.any(CircularBuffer),
        },
      })
      expect(workerNode.usage.tasks.executed).toBeGreaterThan(0)
      expect(workerNode.usage.tasks.executed).toBeLessThanOrEqual(
        numberOfWorkers * maxMultiplier
      )
    }
    pool.setWorkerChoiceStrategy(WorkerChoiceStrategies.FAIR_SHARE)
    for (const workerNode of pool.workerNodes) {
      expect(workerNode.usage).toStrictEqual({
        elu: {
          active: {
            history: expect.any(CircularBuffer),
          },
          idle: {
            history: expect.any(CircularBuffer),
          },
        },
        runTime: {
          history: expect.any(CircularBuffer),
        },
        tasks: {
          executed: expect.any(Number),
          executing: 0,
          failed: 0,
          maxQueued: 0,
          queued: 0,
          sequentiallyStolen: 0,
          stolen: 0,
        },
        waitTime: {
          history: expect.any(CircularBuffer),
        },
      })
      expect(workerNode.usage.tasks.executed).toBeGreaterThan(0)
      expect(workerNode.usage.tasks.executed).toBeLessThanOrEqual(
        numberOfWorkers * maxMultiplier
      )
    }
    await pool.destroy()
  })

  it("Verify that pool event emitter 'ready' event can register a callback", async () => {
    const pool = new DynamicClusterPool(
      Math.floor(numberOfWorkers / 2),
      numberOfWorkers,
      './tests/worker-files/cluster/testWorker.mjs'
    )
    expect(pool.emitter.eventNames()).toStrictEqual([])
    let poolInfo
    let poolReady = 0
    pool.emitter.on(PoolEvents.ready, info => {
      ++poolReady
      poolInfo = info
    })
    await waitPoolEvents(pool, PoolEvents.ready, 1)
    expect(pool.emitter.eventNames()).toStrictEqual([PoolEvents.ready])
    expect(poolReady).toBe(1)
    expect(poolInfo).toStrictEqual({
      busyWorkerNodes: 0,
      defaultStrategy: WorkerChoiceStrategies.LEAST_USED,
      dynamicWorkerNodes: 0,
      executedTasks: 0,
      executingTasks: 0,
      failedTasks: 0,
      idleWorkerNodes: Math.floor(numberOfWorkers / 2),
      maxSize: numberOfWorkers,
      minSize: Math.floor(numberOfWorkers / 2),
      ready: true,
      started: true,
      strategyRetries: expect.any(Number),
      type: PoolTypes.dynamic,
      version,
      worker: WorkerTypes.cluster,
      workerNodes: Math.floor(numberOfWorkers / 2),
    })
    await pool.destroy()
  })

  it("Verify that pool event emitter 'busy' and 'busyEnd' events can register a callback", async () => {
    const pool = new FixedThreadPool(
      numberOfWorkers,
      './tests/worker-files/thread/testWorker.mjs'
    )
    expect(pool.emitter.eventNames()).toStrictEqual([])
    const promises = new Set()
    let poolBusy = 0
    let poolBusyInfo
    pool.emitter.on(PoolEvents.busy, info => {
      ++poolBusy
      poolBusyInfo = info
    })
    let poolBusyEnd = 0
    let poolBusyEndInfo
    pool.emitter.on(PoolEvents.busyEnd, info => {
      ++poolBusyEnd
      poolBusyEndInfo = info
    })
    expect(pool.emitter.eventNames()).toStrictEqual([
      PoolEvents.busy,
      PoolEvents.busyEnd,
    ])
    for (let i = 0; i < numberOfWorkers * 2; i++) {
      promises.add(pool.execute())
    }
    await Promise.all(promises)
    expect(poolBusy).toBe(1)
    expect(poolBusyInfo).toStrictEqual({
      busyWorkerNodes: numberOfWorkers,
      defaultStrategy: WorkerChoiceStrategies.LEAST_USED,
      executedTasks: expect.any(Number),
      executingTasks: expect.any(Number),
      failedTasks: expect.any(Number),
      idleWorkerNodes: 0,
      maxSize: numberOfWorkers,
      minSize: numberOfWorkers,
      ready: true,
      started: true,
      strategyRetries: expect.any(Number),
      type: PoolTypes.fixed,
      version,
      worker: WorkerTypes.thread,
      workerNodes: numberOfWorkers,
    })
    expect(poolBusyEnd).toBe(1)
    expect(poolBusyEndInfo).toStrictEqual({
      busyWorkerNodes: expect.any(Number),
      defaultStrategy: WorkerChoiceStrategies.LEAST_USED,
      executedTasks: expect.any(Number),
      executingTasks: expect.any(Number),
      failedTasks: expect.any(Number),
      idleWorkerNodes: expect.any(Number),
      maxSize: numberOfWorkers,
      minSize: numberOfWorkers,
      ready: true,
      started: true,
      strategyRetries: expect.any(Number),
      type: PoolTypes.fixed,
      version,
      worker: WorkerTypes.thread,
      workerNodes: numberOfWorkers,
    })
    expect(poolBusyEndInfo.busyWorkerNodes).toBeLessThan(numberOfWorkers)
    await pool.destroy()
  })

  it.each([
    [
      'cluster',
      DynamicClusterPool,
      FixedClusterPool,
      './tests/worker-files/cluster/testWorker.mjs',
    ],
    [
      'thread',
      DynamicThreadPool,
      FixedThreadPool,
      './tests/worker-files/thread/testWorker.mjs',
    ],
  ])(
    'emits %s fullEnd before empty without a full listener despite subclass members',
    async (_, Pool, FixedPool, workerFile) => {
      class CustomPool extends Pool {
        dynamicLifecycleState = undefined
        dynamicPoolEmpty = false
        dynamicPoolEmptyEventEmitted = true
        dynamicPoolFull = true
        dynamicPoolFullEventEmitted = true

        workerTaskFunctionBootstraps = new Map()
      }
      const pool = new CustomPool(0, 1, workerFile, { startWorkers: false })
      try {
        expect(pool).toBeInstanceOf(FixedPool)
        const events = []
        pool.emitter.on(PoolEvents.fullEnd, ({ workerNodes }) => {
          events.push([PoolEvents.fullEnd, workerNodes])
        })
        pool.emitter.on(PoolEvents.empty, ({ workerNodes }) => {
          events.push([PoolEvents.empty, workerNodes])
        })

        expect(pool.info.ready).toBe(false)
        pool.start()
        expect(pool.info.ready).toBe(true)
        expect(events).toStrictEqual([])
        await pool.execute()
        await pool.destroy()
        expect(events).toStrictEqual([
          [PoolEvents.fullEnd, 0],
          [PoolEvents.empty, 0],
        ])
        pool.emitter.on(PoolEvents.full, ({ workerNodes }) => {
          events.push([PoolEvents.full, workerNodes])
        })
        pool.start()
        await pool.execute()
        await pool.destroy()
        expect(events.slice(2)).toStrictEqual([
          [PoolEvents.full, 1],
          [PoolEvents.fullEnd, 0],
          [PoolEvents.empty, 0],
        ])
        expect(pool.dynamicPoolEmptyEventEmitted).toBe(true)
        expect(pool.dynamicPoolFullEventEmitted).toBe(true)
      } finally {
        if (pool.info.started) {
          await pool.destroy()
        }
      }
    }
  )

  it.each([
    [
      'cluster',
      DynamicClusterPool,
      './tests/worker-files/cluster/testWorker.mjs',
    ],
    ['thread', DynamicThreadPool, './tests/worker-files/thread/testWorker.mjs'],
  ])(
    'emits %s growth and teardown events through instance and prototype proxies',
    async (_, Pool, workerFile) => {
      const ConstructorProxy = new Proxy(Pool, {
        has: (target, key) =>
          typeof key !== 'symbol' && Reflect.has(target, key),
      })
      const reflected = new ConstructorProxy(0, 1, workerFile, {
        startWorkers: false,
      })
      expect(reflected.info).toMatchObject({ maxSize: 1, started: false })

      class CustomPool extends Pool {
        growIfNeeded () {
          if (this.shallCreateDynamicWorker()) {
            this.createAndSetupDynamicWorkerNode()
          }
        }
      }
      Object.setPrototypeOf(
        CustomPool.prototype,
        new Proxy(Object.create(Pool.prototype), {
          getPrototypeOf: () => null,
          has: (target, key) =>
            typeof key !== 'symbol' && Reflect.has(target, key),
        })
      )
      const target = new CustomPool(0, 1, workerFile)
      const selector = vi.spyOn(target, 'chooseWorkerNode')
      const pool = new Proxy(target, {
        get: (target, key, receiver) =>
          typeof key === 'symbol'
            ? undefined
            : Reflect.get(target, key, receiver),
        getOwnPropertyDescriptor: (target, key) =>
          typeof key === 'symbol'
            ? undefined
            : Reflect.getOwnPropertyDescriptor(target, key),
        getPrototypeOf: () => null,
        has: (target, key) =>
          typeof key !== 'symbol' && Reflect.has(target, key),
      })
      const events = []
      for (const event of [
        PoolEvents.full,
        PoolEvents.fullEnd,
        PoolEvents.empty,
      ]) {
        pool.emitter.on(event, ({ workerNodes }) => {
          events.push([event, workerNodes])
        })
      }
      try {
        pool.growIfNeeded()
        expect(events).toStrictEqual([[PoolEvents.full, 1]])
        await pool.execute({ n: 1 })
        await pool.destroy()
        expect(events).toStrictEqual([
          [PoolEvents.full, 1],
          [PoolEvents.fullEnd, 0],
          [PoolEvents.empty, 0],
        ])
        pool.start()
        await pool.execute({ n: 1 })
        expect(pool.info.workerNodes).toBe(1)
      } finally {
        selector.mockRestore()
        if (pool.info.started) {
          await pool.destroy()
        }
      }
    }
  )

  it.each([
    [
      'dynamic cluster',
      PoolTypes.dynamic,
      DynamicClusterPool,
      './tests/worker-files/cluster/testMultipleTaskFunctionsWorker.mjs',
    ],
    [
      'dynamic thread',
      PoolTypes.dynamic,
      DynamicThreadPool,
      './tests/worker-files/thread/testMultipleTaskFunctionsWorker.mjs',
    ],
    [
      'fixed cluster',
      PoolTypes.fixed,
      FixedClusterPool,
      './tests/worker-files/cluster/testMultipleTaskFunctionsWorker.mjs',
    ],
    [
      'fixed thread',
      PoolTypes.fixed,
      FixedThreadPool,
      './tests/worker-files/thread/testMultipleTaskFunctionsWorker.mjs',
    ],
  ])(
    'preserves %s back pressure below maximum through a proxy that wraps worker nodes',
    async (_, mode, Pool, workerFile) => {
      class CustomPool extends Pool {
        get schedulingState () {
          return {
            busy: this.busy,
            canGrow: this.shallCreateDynamicWorker(),
          }
        }

        get type () {
          return PoolTypes.dynamic
        }
      }
      const opts = { enableTasksQueue: true, tasksQueueOptions: { size: 1 } }
      const hideSymbols = {
        get: (target, key, receiver) =>
          typeof key === 'symbol'
            ? undefined
            : Reflect.get(target, key, receiver),
        has: (target, key) =>
          typeof key !== 'symbol' && Reflect.has(target, key),
      }
      if (mode === PoolTypes.dynamic) {
        Object.setPrototypeOf(
          CustomPool.prototype,
          new Proxy(Object.create(Pool.prototype), {
            getPrototypeOf: () => null,
          })
        )
        expect(
          () =>
            new CustomPool(2, 1, workerFile, {
              startWorkers: false,
            })
        ).toThrow(RangeError)
      }
      Object.setPrototypeOf(
        CustomPool.prototype,
        new Proxy(Pool.prototype, hideSymbols)
      )
      const target =
        mode === PoolTypes.dynamic
          ? new CustomPool(1, 2, workerFile, opts)
          : new CustomPool(1, workerFile, opts, 2)
      const workerNodes = new Proxy(target.workerNodes, {})
      const pool = new Proxy(target, {
        ...hideSymbols,
        get: (target, key, receiver) => {
          if (key === 'workerNodes') return workerNodes
          const value = hideSymbols.get(target, key, receiver)
          return typeof value === 'function' ? value.bind(receiver) : value
        },
        getOwnPropertyDescriptor: (target, key) =>
          typeof key === 'symbol'
            ? undefined
            : Reflect.getOwnPropertyDescriptor(target, key),
      })
      try {
        await waitPoolEvents(pool, PoolEvents.ready, 1)
        const tasks = Promise.all([
          pool.execute({ n: 3 }, 'factorial'),
          pool.execute({ n: 4 }, 'factorial'),
        ])
        const saturatedWorkerInfo = pool.info
        const schedulingState = pool.schedulingState
        await expect(tasks).resolves.toStrictEqual([6, 24])
        expect(schedulingState).toStrictEqual({
          busy: mode === PoolTypes.fixed,
          canGrow: mode === PoolTypes.dynamic,
        })
        expect(saturatedWorkerInfo).toMatchObject({
          backPressure: mode === PoolTypes.fixed,
          backPressureWorkerNodes: 1,
          queuedTasks: 1,
          workerNodes: 1,
        })
      } finally {
        await pool.destroy()
      }
      expect(pool.info).toMatchObject({ backPressure: false, workerNodes: 0 })
    }
  )

  it("Verify that pool event emitter 'full' and 'fullEnd' events can register a callback", async () => {
    const pool = new DynamicClusterPool(
      Math.floor(numberOfWorkers / 2),
      numberOfWorkers,
      './tests/worker-files/cluster/testWorker.mjs'
    )
    expect(pool.emitter.eventNames()).toStrictEqual([])
    const promises = new Set()
    let poolFull = 0
    let poolFullInfo
    pool.emitter.on(PoolEvents.full, info => {
      ++poolFull
      poolFullInfo = info
    })
    let poolFullEnd = 0
    let poolFullEndInfo
    pool.emitter.on(PoolEvents.fullEnd, info => {
      ++poolFullEnd
      poolFullEndInfo = info
    })
    expect(pool.emitter.eventNames()).toStrictEqual([
      PoolEvents.full,
      PoolEvents.fullEnd,
    ])
    for (let i = 0; i < numberOfWorkers * 2; i++) {
      promises.add(pool.execute())
    }
    await Promise.all(promises)
    expect(poolFull).toBe(1)
    expect(poolFullInfo).toStrictEqual({
      busyWorkerNodes: expect.any(Number),
      defaultStrategy: WorkerChoiceStrategies.LEAST_USED,
      dynamicWorkerNodes: Math.floor(numberOfWorkers / 2),
      executedTasks: expect.any(Number),
      executingTasks: expect.any(Number),
      failedTasks: expect.any(Number),
      idleWorkerNodes: expect.any(Number),
      maxSize: numberOfWorkers,
      minSize: Math.floor(numberOfWorkers / 2),
      ready: true,
      started: true,
      strategyRetries: expect.any(Number),
      type: PoolTypes.dynamic,
      version,
      worker: WorkerTypes.cluster,
      workerNodes: numberOfWorkers,
    })
    await waitPoolEvents(pool, PoolEvents.fullEnd, 1)
    expect(poolFullEnd).toBe(1)
    expect(poolFullEndInfo).toStrictEqual({
      busyWorkerNodes: expect.any(Number),
      defaultStrategy: WorkerChoiceStrategies.LEAST_USED,
      dynamicWorkerNodes: 0,
      executedTasks: expect.any(Number),
      executingTasks: expect.any(Number),
      failedTasks: expect.any(Number),
      idleWorkerNodes: expect.any(Number),
      maxSize: numberOfWorkers,
      minSize: Math.floor(numberOfWorkers / 2),
      ready: true,
      started: true,
      strategyRetries: expect.any(Number),
      type: PoolTypes.dynamic,
      version,
      worker: WorkerTypes.cluster,
      workerNodes: Math.floor(numberOfWorkers / 2),
    })
    await pool.destroy()
  })

  it("Verify that pool event emitter 'backPressure' and 'backPressureEnd' events can register a callback", async () => {
    const pool = new FixedThreadPool(
      numberOfWorkers,
      './tests/worker-files/thread/testWorker.mjs',
      {
        enableTasksQueue: true,
      }
    )
    expect(pool.emitter.eventNames()).toStrictEqual([])
    const promises = new Set()
    let poolBackPressure = 0
    let poolBackPressureInfo
    pool.emitter.on(PoolEvents.backPressure, info => {
      ++poolBackPressure
      poolBackPressureInfo = info
    })
    let poolBackPressureEnd = 0
    let poolBackPressureEndInfo
    pool.emitter.on(PoolEvents.backPressureEnd, info => {
      ++poolBackPressureEnd
      poolBackPressureEndInfo = info
    })
    expect(pool.emitter.eventNames()).toStrictEqual([
      PoolEvents.backPressure,
      PoolEvents.backPressureEnd,
    ])
    for (let i = 0; i < numberOfWorkers * 10; i++) {
      promises.add(pool.execute())
    }
    await Promise.all(promises)
    expect(poolBackPressure).toBe(1)
    expect(poolBackPressureInfo).toStrictEqual({
      backPressure: true,
      backPressureWorkerNodes: numberOfWorkers,
      busyWorkerNodes: expect.any(Number),
      defaultStrategy: WorkerChoiceStrategies.LEAST_USED,
      executedTasks: expect.any(Number),
      executingTasks: expect.any(Number),
      failedTasks: expect.any(Number),
      idleWorkerNodes: expect.any(Number),
      maxQueuedTasks: expect.any(Number),
      maxSize: numberOfWorkers,
      minSize: numberOfWorkers,
      queuedTasks: expect.any(Number),
      ready: true,
      started: true,
      stealingWorkerNodes: expect.any(Number),
      stolenTasks: expect.any(Number),
      strategyRetries: expect.any(Number),
      type: PoolTypes.fixed,
      version,
      worker: WorkerTypes.thread,
      workerNodes: numberOfWorkers,
    })
    expect(poolBackPressureEnd).toBe(1)
    expect(poolBackPressureEndInfo).toStrictEqual({
      backPressure: false,
      backPressureWorkerNodes: expect.any(Number),
      busyWorkerNodes: expect.any(Number),
      defaultStrategy: WorkerChoiceStrategies.LEAST_USED,
      executedTasks: expect.any(Number),
      executingTasks: expect.any(Number),
      failedTasks: expect.any(Number),
      idleWorkerNodes: expect.any(Number),
      maxQueuedTasks: expect.any(Number),
      maxSize: numberOfWorkers,
      minSize: numberOfWorkers,
      queuedTasks: expect.any(Number),
      ready: true,
      started: true,
      stealingWorkerNodes: expect.any(Number),
      stolenTasks: expect.any(Number),
      strategyRetries: expect.any(Number),
      type: PoolTypes.fixed,
      version,
      worker: WorkerTypes.thread,
      workerNodes: numberOfWorkers,
    })
    expect(poolBackPressureEndInfo.backPressureWorkerNodes).toBeLessThan(
      numberOfWorkers
    )
    await pool.destroy()
  })

  it("Verify that pool event emitter 'empty' event can register a callback", async () => {
    const pool = new DynamicClusterPool(
      0,
      numberOfWorkers,
      './tests/worker-files/cluster/testWorker.mjs'
    )
    expect(pool.emitter.eventNames()).toStrictEqual([])
    const promises = new Set()
    let poolEmpty = 0
    let poolInfo
    pool.emitter.on(PoolEvents.empty, info => {
      ++poolEmpty
      poolInfo = info
    })
    expect(pool.emitter.eventNames()).toStrictEqual([PoolEvents.empty])
    for (let i = 0; i < numberOfWorkers; i++) {
      promises.add(pool.execute())
    }
    await Promise.all(promises)
    await waitPoolEvents(pool, PoolEvents.empty, 1)
    expect(poolEmpty).toBe(1)
    expect(poolInfo).toStrictEqual({
      busyWorkerNodes: 0,
      defaultStrategy: WorkerChoiceStrategies.LEAST_USED,
      dynamicWorkerNodes: 0,
      executedTasks: expect.any(Number),
      executingTasks: expect.any(Number),
      failedTasks: expect.any(Number),
      idleWorkerNodes: 0,
      maxSize: numberOfWorkers,
      minSize: 0,
      ready: true,
      started: true,
      strategyRetries: expect.any(Number),
      type: PoolTypes.dynamic,
      version,
      worker: WorkerTypes.cluster,
      workerNodes: 0,
    })
    await pool.destroy()
  })

  it('Verify that destroy() waits for queued tasks to finish', async () => {
    const tasksFinishedTimeout = 2500
    const pool = new FixedThreadPool(
      numberOfWorkers,
      './tests/worker-files/thread/asyncWorker.mjs',
      {
        enableTasksQueue: true,
        tasksQueueOptions: { tasksFinishedTimeout },
      }
    )
    const maxMultiplier = 4
    let tasksFinished = 0
    for (const workerNode of pool.workerNodes) {
      workerNode.on('taskFinished', () => {
        ++tasksFinished
      })
    }
    for (let i = 0; i < numberOfWorkers * maxMultiplier; i++) {
      pool.execute()
    }
    expect(pool.info.queuedTasks).toBeGreaterThan(0)
    const startTime = performance.now()
    await pool.destroy()
    const elapsedTime = performance.now() - startTime
    expect(tasksFinished).toBeLessThanOrEqual(numberOfWorkers * maxMultiplier)
    expect(elapsedTime).toBeGreaterThanOrEqual(2000)
    // Worker kill message response timeout is 1000ms
    expect(elapsedTime).toBeLessThanOrEqual(
      tasksFinishedTimeout + 1000 * tasksFinished + 1000
    )
  })

  for (const { PoolClass, workerFilePath, workerType } of [
    {
      PoolClass: FixedClusterPool,
      workerFilePath: './tests/worker-files/cluster/asyncWorker.mjs',
      workerType: WorkerTypes.cluster,
    },
    {
      PoolClass: FixedThreadPool,
      workerFilePath: './tests/worker-files/thread/asyncWorker.mjs',
      workerType: WorkerTypes.thread,
    },
  ]) {
    it(`Verify that destroy() waits until the tasks finished timeout is reached in a ${workerType} pool`, async () => {
      const tasksFinishedTimeout = 1000
      const pool = new PoolClass(numberOfWorkers, workerFilePath, {
        enableTasksQueue: true,
        tasksQueueOptions: { tasksFinishedTimeout },
      })
      const maxMultiplier = 4
      let tasksFinished = 0
      for (const workerNode of pool.workerNodes) {
        workerNode.on('taskFinished', () => {
          ++tasksFinished
        })
      }
      for (let i = 0; i < numberOfWorkers * maxMultiplier; i++) {
        pool.execute()
      }
      expect(pool.info.queuedTasks).toBeGreaterThan(0)
      const startTime = performance.now()
      await pool.destroy()
      const elapsedTime = performance.now() - startTime
      expect(tasksFinished).toBe(0)
      // Allow task timeout, 1000ms per kill response, and 100ms scheduling slack.
      expect(elapsedTime).toBeLessThanOrEqual(
        tasksFinishedTimeout + 1000 * tasksFinished + 1100
      )
    })
  }

  it('Verify that pool asynchronous resource track tasks execution', async () => {
    let taskAsyncId
    let initCalls = 0
    let beforeCalls = 0
    let afterCalls = 0
    let resolveCalls = 0
    const hook = createHook({
      after (asyncId) {
        if (asyncId === taskAsyncId) afterCalls++
      },
      before (asyncId) {
        if (asyncId === taskAsyncId) beforeCalls++
      },
      init (asyncId, type) {
        if (type === 'poolifier:task') {
          initCalls++
          taskAsyncId = asyncId
        }
      },
      promiseResolve () {
        if (executionAsyncId() === taskAsyncId) resolveCalls++
      },
    })
    const pool = new FixedThreadPool(
      numberOfWorkers,
      './tests/worker-files/thread/testWorker.mjs'
    )
    hook.enable()
    await pool.execute()
    hook.disable()
    expect(initCalls).toBe(1)
    expect(beforeCalls).toBe(1)
    expect(afterCalls).toBe(1)
    expect(resolveCalls).toBe(1)
    await pool.destroy()
  })

  it('Verify that hasTaskFunction() is working', async () => {
    const dynamicThreadPool = new DynamicThreadPool(
      Math.floor(numberOfWorkers / 2),
      numberOfWorkers,
      './tests/worker-files/thread/testMultipleTaskFunctionsWorker.mjs'
    )
    await waitPoolEvents(dynamicThreadPool, PoolEvents.ready, 1)
    expect(dynamicThreadPool.hasTaskFunction(DEFAULT_TASK_NAME)).toBe(true)
    expect(dynamicThreadPool.hasTaskFunction('jsonIntegerSerialization')).toBe(
      true
    )
    expect(dynamicThreadPool.hasTaskFunction('factorial')).toBe(true)
    expect(dynamicThreadPool.hasTaskFunction('fibonacci')).toBe(true)
    expect(dynamicThreadPool.hasTaskFunction('unknown')).toBe(false)
    await dynamicThreadPool.destroy()
    const fixedClusterPool = new FixedClusterPool(
      numberOfWorkers,
      './tests/worker-files/cluster/testMultipleTaskFunctionsWorker.mjs'
    )
    await waitPoolEvents(fixedClusterPool, PoolEvents.ready, 1)
    expect(fixedClusterPool.hasTaskFunction(DEFAULT_TASK_NAME)).toBe(true)
    expect(fixedClusterPool.hasTaskFunction('jsonIntegerSerialization')).toBe(
      true
    )
    expect(fixedClusterPool.hasTaskFunction('factorial')).toBe(true)
    expect(fixedClusterPool.hasTaskFunction('fibonacci')).toBe(true)
    expect(fixedClusterPool.hasTaskFunction('unknown')).toBe(false)
    await fixedClusterPool.destroy()
  })

  it('Verify that addTaskFunction() is working', async () => {
    const dynamicThreadPool = new DynamicThreadPool(
      Math.floor(numberOfWorkers / 2),
      numberOfWorkers,
      './tests/worker-files/thread/testWorker.mjs'
    )
    await waitPoolEvents(dynamicThreadPool, PoolEvents.ready, 1)
    await expect(
      dynamicThreadPool.addTaskFunction(0, () => {})
    ).rejects.toThrow(new TypeError('name argument must be a string'))
    await expect(
      dynamicThreadPool.addTaskFunction('', () => {})
    ).rejects.toThrow(
      new TypeError('name argument must not be an empty string')
    )
    await expect(dynamicThreadPool.addTaskFunction('test', 0)).rejects.toThrow(
      new TypeError('taskFunction property must be a function')
    )
    await expect(dynamicThreadPool.addTaskFunction('test', '')).rejects.toThrow(
      new TypeError('taskFunction property must be a function')
    )
    await expect(
      dynamicThreadPool.addTaskFunction('test', { taskFunction: 0 })
    ).rejects.toThrow(new TypeError('taskFunction property must be a function'))
    await expect(
      dynamicThreadPool.addTaskFunction('test', { taskFunction: '' })
    ).rejects.toThrow(new TypeError('taskFunction property must be a function'))
    await expect(
      dynamicThreadPool.addTaskFunction('test', {
        priority: -21,
        taskFunction: () => {},
      })
    ).rejects.toThrow(
      new RangeError("Property 'priority' must be between -20 and 19")
    )
    await expect(
      dynamicThreadPool.addTaskFunction('test', {
        priority: 20,
        taskFunction: () => {},
      })
    ).rejects.toThrow(
      new RangeError("Property 'priority' must be between -20 and 19")
    )
    await expect(
      dynamicThreadPool.addTaskFunction('test', {
        strategy: 'invalidStrategy',
        taskFunction: () => {},
      })
    ).rejects.toThrow(
      new Error("Invalid worker choice strategy 'invalidStrategy'")
    )
    expect(dynamicThreadPool.listTaskFunctionsProperties()).toStrictEqual([
      { name: DEFAULT_TASK_NAME },
      { name: 'test' },
    ])
    expect([
      ...dynamicThreadPool.workerChoiceStrategiesContext.workerChoiceStrategies.keys(),
    ]).toStrictEqual([WorkerChoiceStrategies.LEAST_USED])
    const echoTaskFunction = data => {
      return data
    }
    await expect(
      dynamicThreadPool.addTaskFunction('echo', {
        strategy: WorkerChoiceStrategies.LEAST_ELU,
        taskFunction: echoTaskFunction,
      })
    ).resolves.toBe(true)
    expect([
      ...dynamicThreadPool.workerChoiceStrategiesContext.workerChoiceStrategies.keys(),
    ]).toStrictEqual([
      WorkerChoiceStrategies.LEAST_USED,
      WorkerChoiceStrategies.LEAST_ELU,
    ])
    expect(dynamicThreadPool.listTaskFunctionsProperties()).toStrictEqual([
      { name: DEFAULT_TASK_NAME },
      { name: 'test' },
      { name: 'echo', strategy: WorkerChoiceStrategies.LEAST_ELU },
    ])
    const taskFunctionData = { test: 'test' }
    const echoResult = await dynamicThreadPool.execute(taskFunctionData, 'echo')
    expect(echoResult).toStrictEqual(taskFunctionData)
    for (const workerNode of dynamicThreadPool.workerNodes) {
      expect(workerNode.getTaskFunctionWorkerUsage('echo')).toStrictEqual({
        elu: expect.objectContaining({
          active: expect.objectContaining({
            history: expect.any(CircularBuffer),
          }),
          idle: expect.objectContaining({
            history: expect.any(CircularBuffer),
          }),
        }),
        runTime: {
          history: expect.any(CircularBuffer),
        },
        tasks: {
          executed: expect.any(Number),
          executing: 0,
          failed: 0,
          queued: 0,
          sequentiallyStolen: 0,
          stolen: 0,
        },
        waitTime: expect.objectContaining({
          history: expect.any(CircularBuffer),
        }),
      })
      expect(
        workerNode.getTaskFunctionWorkerUsage('echo').tasks.executed
      ).toBeGreaterThan(0)
      if (
        workerNode.getTaskFunctionWorkerUsage('echo').waitTime.aggregate == null
      ) {
        expect(
          workerNode.getTaskFunctionWorkerUsage('echo').waitTime.aggregate
        ).toBeUndefined()
      } else {
        expect(
          workerNode.getTaskFunctionWorkerUsage('echo').waitTime.aggregate
        ).toBeGreaterThan(0)
      }
      if (
        workerNode.getTaskFunctionWorkerUsage('echo').elu.active.aggregate ==
        null
      ) {
        expect(
          workerNode.getTaskFunctionWorkerUsage('echo').elu.active.aggregate
        ).toBeUndefined()
      } else {
        expect(
          workerNode.getTaskFunctionWorkerUsage('echo').elu.active.aggregate
        ).toBeGreaterThan(0)
      }
      if (
        workerNode.getTaskFunctionWorkerUsage('echo').elu.idle.aggregate == null
      ) {
        expect(
          workerNode.getTaskFunctionWorkerUsage('echo').elu.idle.aggregate
        ).toBeUndefined()
      } else {
        expect(
          workerNode.getTaskFunctionWorkerUsage('echo').elu.idle.aggregate
        ).toBeGreaterThanOrEqual(0)
      }
      if (
        workerNode.getTaskFunctionWorkerUsage('echo').elu.utilization == null
      ) {
        expect(
          workerNode.getTaskFunctionWorkerUsage('echo').elu.utilization
        ).toBeUndefined()
      } else {
        expect(
          workerNode.getTaskFunctionWorkerUsage('echo').elu.utilization
        ).toBeGreaterThanOrEqual(0)
        expect(
          workerNode.getTaskFunctionWorkerUsage('echo').elu.utilization
        ).toBeLessThanOrEqual(1)
      }
    }
    await dynamicThreadPool.destroy()
  })

  it('Verify that addTaskFunction() with workerNodeKeys is working', async () => {
    const dynamicThreadPool = new DynamicThreadPool(
      Math.floor(numberOfWorkers / 2),
      numberOfWorkers,
      './tests/worker-files/thread/testWorker.mjs'
    )
    await waitPoolEvents(dynamicThreadPool, PoolEvents.ready, 1)
    const poolWorkerNodeKeys = [...dynamicThreadPool.workerNodes.keys()]

    // Test with valid workerNodeKeys
    const echoTaskFunction = data => {
      return data
    }
    await expect(
      dynamicThreadPool.addTaskFunction('affinityEcho', {
        taskFunction: echoTaskFunction,
        workerNodeKeys: [poolWorkerNodeKeys[0]],
      })
    ).resolves.toBe(true)

    // Test with invalid workerNodeKeys (out of range)
    await expect(
      dynamicThreadPool.addTaskFunction('invalidKeys', {
        taskFunction: () => {},
        workerNodeKeys: [999],
      })
    ).rejects.toThrow(
      new RangeError(
        'Cannot add a task function with invalid worker node keys: 999. Valid keys are: 0..1'
      )
    )

    // Test with empty array workerNodeKeys
    await expect(
      dynamicThreadPool.addTaskFunction('emptyKeys', {
        taskFunction: () => {},
        workerNodeKeys: [],
      })
    ).rejects.toThrow(
      new RangeError('Invalid worker node keys: must not be an empty array')
    )

    // Test exceeding max workers
    const tooManyKeys = Array.from({ length: numberOfWorkers + 1 }, (_, i) => i)
    await expect(
      dynamicThreadPool.addTaskFunction('tooManyKeys', {
        taskFunction: () => {},
        workerNodeKeys: tooManyKeys,
      })
    ).rejects.toThrow(
      new RangeError(
        'Cannot add a task function with more worker node keys than the maximum number of workers in the pool'
      )
    )

    // Test with duplicate workerNodeKeys
    await expect(
      dynamicThreadPool.addTaskFunction('duplicateKeys', {
        taskFunction: () => {},
        workerNodeKeys: [poolWorkerNodeKeys[0], poolWorkerNodeKeys[0]],
      })
    ).rejects.toThrow(
      new TypeError('Invalid worker node keys: must not contain duplicates')
    )

    // Test with non-integer values
    await expect(
      dynamicThreadPool.addTaskFunction('nonIntegerKeys', {
        taskFunction: () => {},
        workerNodeKeys: [1.5],
      })
    ).rejects.toThrow(
      new TypeError(
        "Invalid worker node key '1.5': must be a non-negative safe integer"
      )
    )

    // Test with negative values
    await expect(
      dynamicThreadPool.addTaskFunction('negativeKeys', {
        taskFunction: () => {},
        workerNodeKeys: [-1],
      })
    ).rejects.toThrow(
      new TypeError(
        "Invalid worker node key '-1': must be a non-negative safe integer"
      )
    )

    await dynamicThreadPool.destroy()
  })

  it('Verify that execute() respects workerNodeKeys affinity', async () => {
    const dynamicThreadPool = new DynamicThreadPool(
      Math.floor(numberOfWorkers / 2),
      numberOfWorkers,
      './tests/worker-files/thread/testWorker.mjs'
    )
    await waitPoolEvents(dynamicThreadPool, PoolEvents.ready, 1)
    const poolWorkerNodeKeys = [...dynamicThreadPool.workerNodes.keys()]

    // Add task function with affinity to first worker only
    const affinityTaskFunction = data => {
      return data
    }
    await dynamicThreadPool.addTaskFunction('affinityTask', {
      taskFunction: affinityTaskFunction,
      workerNodeKeys: [poolWorkerNodeKeys[0]],
    })

    // Reset task counts to track new executions
    for (const workerNode of dynamicThreadPool.workerNodes) {
      workerNode.usage.tasks.executed = 0
    }

    // Execute multiple tasks with affinity
    const numTasks = 5
    const tasks = []
    for (let i = 0; i < numTasks; i++) {
      tasks.push(dynamicThreadPool.execute({ test: i }, 'affinityTask'))
    }
    await Promise.all(tasks)

    // Verify that only the affinity worker received the tasks
    const affinityWorkerNode =
      dynamicThreadPool.workerNodes[poolWorkerNodeKeys[0]]
    expect(affinityWorkerNode.usage.tasks.executed).toBe(numTasks)

    // Other workers should have 0 tasks from affinityTask
    for (let i = 0; i < dynamicThreadPool.workerNodes.length; i++) {
      if (i !== poolWorkerNodeKeys[0]) {
        expect(dynamicThreadPool.workerNodes[i].usage.tasks.executed).toBe(0)
      }
    }

    await dynamicThreadPool.destroy()
  })

  it('Verify that execute() creates dynamic workers for workerNodeKeys affinity', async () => {
    const dynamicThreadPool = new DynamicThreadPool(
      1,
      4,
      './tests/worker-files/thread/testWorker.mjs'
    )
    await waitPoolEvents(dynamicThreadPool, PoolEvents.ready, 1)
    expect(dynamicThreadPool.workerNodes.length).toBe(1)

    await dynamicThreadPool.addTaskFunction('affinityBeyondMin', {
      taskFunction: data => data,
      workerNodeKeys: [2, 3],
    })

    for (const workerNode of dynamicThreadPool.workerNodes) {
      workerNode.usage.tasks.executed = 0
    }

    const tasks = []
    for (let i = 0; i < 4; i++) {
      tasks.push(dynamicThreadPool.execute({ test: i }, 'affinityBeyondMin'))
    }
    await Promise.all(tasks)

    expect(dynamicThreadPool.workerNodes.length).toBeGreaterThanOrEqual(4)
    const executedOnAffinity =
      dynamicThreadPool.workerNodes[2].usage.tasks.executed +
      dynamicThreadPool.workerNodes[3].usage.tasks.executed
    expect(executedOnAffinity).toBe(4)

    await dynamicThreadPool.destroy()
  })

  it('Verify that removeTaskFunction() is working', async () => {
    const dynamicThreadPool = new DynamicThreadPool(
      Math.floor(numberOfWorkers / 2),
      numberOfWorkers,
      './tests/worker-files/thread/testWorker.mjs'
    )
    await waitPoolEvents(dynamicThreadPool, PoolEvents.ready, 1)
    expect(dynamicThreadPool.listTaskFunctionsProperties()).toStrictEqual([
      { name: DEFAULT_TASK_NAME },
      { name: 'test' },
    ])
    await expect(dynamicThreadPool.removeTaskFunction('test')).rejects.toThrow(
      new Error('Cannot remove a task function not handled on the pool side')
    )
    const echoTaskFunction = data => {
      return data
    }
    await dynamicThreadPool.addTaskFunction('echo', {
      strategy: WorkerChoiceStrategies.LEAST_ELU,
      taskFunction: echoTaskFunction,
    })
    expect([
      ...dynamicThreadPool.workerChoiceStrategiesContext.workerChoiceStrategies.keys(),
    ]).toStrictEqual([
      WorkerChoiceStrategies.LEAST_USED,
      WorkerChoiceStrategies.LEAST_ELU,
    ])
    expect(dynamicThreadPool.listTaskFunctionsProperties()).toStrictEqual([
      { name: DEFAULT_TASK_NAME },
      { name: 'test' },
      { name: 'echo', strategy: WorkerChoiceStrategies.LEAST_ELU },
    ])
    await expect(dynamicThreadPool.removeTaskFunction('echo')).resolves.toBe(
      true
    )
    expect([
      ...dynamicThreadPool.workerChoiceStrategiesContext.workerChoiceStrategies.keys(),
    ]).toStrictEqual([WorkerChoiceStrategies.LEAST_USED])
    expect(dynamicThreadPool.listTaskFunctionsProperties()).toStrictEqual([
      { name: DEFAULT_TASK_NAME },
      { name: 'test' },
    ])
    await dynamicThreadPool.destroy()
  })

  it('Verify that listTaskFunctionsProperties() is working', async () => {
    const dynamicThreadPool = new DynamicThreadPool(
      Math.floor(numberOfWorkers / 2),
      numberOfWorkers,
      './tests/worker-files/thread/testMultipleTaskFunctionsWorker.mjs'
    )
    await waitPoolEvents(dynamicThreadPool, PoolEvents.ready, 1)
    expect(dynamicThreadPool.listTaskFunctionsProperties()).toStrictEqual([
      { name: DEFAULT_TASK_NAME, priority: 1, workerNodeKeys: [0] },
      { name: 'factorial', priority: 1, workerNodeKeys: [0] },
      { name: 'fibonacci', priority: 2, workerNodeKeys: [0, 1] },
      { name: 'jsonIntegerSerialization' },
    ])
    await dynamicThreadPool.destroy()
    const fixedClusterPool = new FixedClusterPool(
      numberOfWorkers,
      './tests/worker-files/cluster/testMultipleTaskFunctionsWorker.mjs'
    )
    await waitPoolEvents(fixedClusterPool, PoolEvents.ready, 1)
    expect(fixedClusterPool.listTaskFunctionsProperties()).toStrictEqual([
      { name: DEFAULT_TASK_NAME, priority: 1, workerNodeKeys: [0] },
      { name: 'factorial', priority: 1, workerNodeKeys: [0] },
      { name: 'fibonacci', priority: 2, workerNodeKeys: [0, 1] },
      { name: 'jsonIntegerSerialization' },
    ])
    await fixedClusterPool.destroy()
  })

  it('Verify that setDefaultTaskFunction() is working', async () => {
    const dynamicThreadPool = new DynamicThreadPool(
      Math.floor(numberOfWorkers / 2),
      numberOfWorkers,
      './tests/worker-files/thread/testMultipleTaskFunctionsWorker.mjs'
    )
    await waitPoolEvents(dynamicThreadPool, PoolEvents.ready, 1)
    const workerId = dynamicThreadPool.workerNodes[0].info.id
    await expect(dynamicThreadPool.setDefaultTaskFunction(0)).rejects.toThrow(
      new Error(
        `Task function operation 'default' failed on worker ${workerId} with error: 'name parameter is not a string'`
      )
    )
    await expect(
      dynamicThreadPool.setDefaultTaskFunction(DEFAULT_TASK_NAME)
    ).rejects.toThrow(
      new Error(
        `Task function operation 'default' failed on worker ${workerId} with error: 'Cannot set the default task function reserved name as the default task function'`
      )
    )
    await expect(
      dynamicThreadPool.setDefaultTaskFunction('unknown')
    ).rejects.toThrow(
      new Error(
        `Task function operation 'default' failed on worker ${workerId} with error: 'Cannot set the default task function to a non-existing task function'`
      )
    )
    expect(dynamicThreadPool.listTaskFunctionsProperties()).toStrictEqual([
      { name: DEFAULT_TASK_NAME, priority: 1, workerNodeKeys: [0] },
      { name: 'factorial', priority: 1, workerNodeKeys: [0] },
      { name: 'fibonacci', priority: 2, workerNodeKeys: [0, 1] },
      { name: 'jsonIntegerSerialization' },
    ])
    await expect(
      dynamicThreadPool.setDefaultTaskFunction('factorial')
    ).resolves.toBe(true)
    expect(dynamicThreadPool.listTaskFunctionsProperties()).toStrictEqual([
      { name: DEFAULT_TASK_NAME, priority: 1, workerNodeKeys: [0] },
      { name: 'factorial', priority: 1, workerNodeKeys: [0] },
      { name: 'fibonacci', priority: 2, workerNodeKeys: [0, 1] },
      { name: 'jsonIntegerSerialization' },
    ])
    await expect(
      dynamicThreadPool.setDefaultTaskFunction('fibonacci')
    ).resolves.toBe(true)
    expect(dynamicThreadPool.listTaskFunctionsProperties()).toStrictEqual([
      { name: DEFAULT_TASK_NAME, priority: 2, workerNodeKeys: [0, 1] },
      { name: 'fibonacci', priority: 2, workerNodeKeys: [0, 1] },
      { name: 'factorial', priority: 1, workerNodeKeys: [0] },
      { name: 'jsonIntegerSerialization' },
    ])
    await dynamicThreadPool.destroy()
  })

  it('Verify that multiple task functions worker is working', async () => {
    const pool = new DynamicClusterPool(
      Math.floor(numberOfWorkers / 2),
      numberOfWorkers,
      './tests/worker-files/cluster/testMultipleTaskFunctionsWorker.mjs'
    )
    const data = { n: 10 }
    const result0 = await pool.execute(data)
    expect(result0).toStrictEqual(3628800)
    const result1 = await pool.execute(data, 'jsonIntegerSerialization')
    expect(result1).toStrictEqual({ ok: 1 })
    const result2 = await pool.execute(data, 'factorial')
    expect(result2).toBe(3628800)
    const result3 = await pool.execute(data, 'fibonacci')
    expect(result3).toBe(55)
    expect(pool.info.executingTasks).toBe(0)
    expect(pool.info.executedTasks).toBe(4)
    for (const workerNode of pool.workerNodes) {
      if (workerNode.info.taskFunctionsProperties == null) {
        continue
      }
      expect(workerNode.info.taskFunctionsProperties).toStrictEqual([
        { name: DEFAULT_TASK_NAME, priority: 1, workerNodeKeys: [0] },
        { name: 'factorial', priority: 1, workerNodeKeys: [0] },
        { name: 'fibonacci', priority: 2, workerNodeKeys: [0, 1] },
        { name: 'jsonIntegerSerialization' },
      ])
      expect(workerNode.taskFunctionsUsage.size).toBe(3)
      expect(workerNode.usage.tasks.executed).toBeGreaterThan(0)
      expect(workerNode.tasksQueue.enablePriority).toBe(true)
      for (const taskFunctionProperties of pool.listTaskFunctionsProperties()) {
        expect(
          workerNode.getTaskFunctionWorkerUsage(taskFunctionProperties.name)
        ).toStrictEqual({
          elu: {
            active: {
              history: expect.any(CircularBuffer),
            },
            idle: {
              history: expect.any(CircularBuffer),
            },
          },
          runTime: {
            history: expect.any(CircularBuffer),
          },
          tasks: {
            executed: expect.any(Number),
            executing: 0,
            failed: 0,
            queued: 0,
            sequentiallyStolen: 0,
            stolen: 0,
          },
          waitTime: {
            history: expect.any(CircularBuffer),
          },
        })
        expect(
          workerNode.getTaskFunctionWorkerUsage(taskFunctionProperties.name)
            .tasks.executed
        ).toBeGreaterThan(0)
      }
      expect(
        workerNode.getTaskFunctionWorkerUsage(DEFAULT_TASK_NAME)
      ).toStrictEqual(
        workerNode.getTaskFunctionWorkerUsage(
          workerNode.info.taskFunctionsProperties[1].name
        )
      )
    }
    await pool.destroy()
  })

  it('Verify that mapExecute() is working', async () => {
    const pool = new DynamicThreadPool(
      Math.floor(numberOfWorkers / 2),
      numberOfWorkers,
      './tests/worker-files/thread/testMultipleTaskFunctionsWorker.mjs'
    )
    await expect(pool.mapExecute()).rejects.toThrow(
      new TypeError('data argument must be a defined iterable')
    )
    await expect(pool.mapExecute(0)).rejects.toThrow(
      new TypeError('data argument must be an iterable')
    )
    await expect(pool.mapExecute([undefined], 0)).rejects.toThrow(
      new TypeError('name argument must be a string')
    )
    await expect(pool.mapExecute([undefined], '')).rejects.toThrow(
      new TypeError('name argument must not be an empty string')
    )
    await expect(pool.mapExecute([undefined], undefined, 0)).rejects.toThrow(
      new TypeError('abortSignals argument must be an iterable')
    )
    await expect(
      pool.mapExecute([undefined], undefined, [undefined])
    ).rejects.toThrow(
      new TypeError('abortSignals argument must be an iterable of AbortSignal')
    )
    await expect(
      pool.mapExecute([undefined], undefined, [
        new AbortController().signal,
        new AbortController().signal,
      ])
    ).rejects.toThrow(
      new Error('data and abortSignals arguments must have the same length')
    )
    await expect(
      pool.mapExecute(
        [undefined],
        undefined,
        [new AbortController().signal],
        {}
      )
    ).rejects.toThrow(new TypeError('transferList argument must be an array'))
    await expect(pool.mapExecute([undefined], 'unknown')).rejects.toThrow(
      new Error("Task function 'unknown' not found")
    )
    let results = await pool.mapExecute(
      Array(4).fill({}),
      'jsonIntegerSerialization',
      Array(4).fill(AbortSignal.timeout(1000))
    )
    expect(results).toStrictEqual([{ ok: 1 }, { ok: 1 }, { ok: 1 }, { ok: 1 }])
    expect(pool.info.executingTasks).toBe(0)
    expect(pool.info.executedTasks).toBe(4)
    results = await pool.mapExecute(
      [{ n: 10 }, { n: 20 }, { n: 30 }, { n: 40 }],
      'factorial',
      Array(4).fill(AbortSignal.timeout(1000))
    )
    expect(results).toStrictEqual([
      3628800, 2432902008176640000, 2.6525285981219103e32, 8.159152832478977e47,
    ])
    expect(pool.info.executingTasks).toBe(0)
    expect(pool.info.executedTasks).toBe(8)
    results = await pool.mapExecute(
      new Set([{ n: 10 }, { n: 20 }, { n: 30 }, { n: 40 }]),
      'factorial',
      new Set([
        AbortSignal.timeout(1000),
        AbortSignal.timeout(1500),
        AbortSignal.timeout(2000),
        AbortSignal.timeout(2500),
      ])
    )
    expect(results).toStrictEqual([
      3628800, 2432902008176640000, 2.6525285981219103e32, 8.159152832478977e47,
    ])
    expect(pool.info.executingTasks).toBe(0)
    expect(pool.info.executedTasks).toBe(12)
    await pool.destroy()
    await expect(pool.mapExecute()).rejects.toThrow(
      new Error('Cannot execute task(s) on not started pool')
    )
  })

  it('Verify that task function objects worker is working', async () => {
    const pool = new DynamicThreadPool(
      Math.floor(numberOfWorkers / 2),
      numberOfWorkers,
      './tests/worker-files/thread/testTaskFunctionObjectsWorker.mjs'
    )
    const data = { n: 10 }
    const result0 = await pool.execute(data)
    expect(result0).toStrictEqual(3628800)
    const result1 = await pool.execute(data, 'jsonIntegerSerialization')
    expect(result1).toStrictEqual({ ok: 1 })
    const result2 = await pool.execute(data, 'factorial')
    expect(result2).toBe(3628800)
    const result3 = await pool.execute(data, 'fibonacci')
    expect(result3).toBe(55)
    expect(pool.info.executingTasks).toBe(0)
    expect(pool.info.executedTasks).toBe(4)
    for (const workerNode of pool.workerNodes) {
      if (workerNode.info.taskFunctionsProperties == null) {
        continue
      }
      expect(workerNode.info.taskFunctionsProperties).toStrictEqual([
        { name: DEFAULT_TASK_NAME, workerNodeKeys: [0] },
        { name: 'factorial', workerNodeKeys: [0] },
        { name: 'fibonacci', priority: -5, workerNodeKeys: [0, 1] },
        { name: 'jsonIntegerSerialization' },
      ])
      expect(workerNode.taskFunctionsUsage.size).toBe(3)
      expect(workerNode.usage.tasks.executed).toBeGreaterThan(0)
      expect(workerNode.tasksQueue.enablePriority).toBe(true)
      for (const taskFunctionProperties of pool.listTaskFunctionsProperties()) {
        expect(
          workerNode.getTaskFunctionWorkerUsage(taskFunctionProperties.name)
        ).toStrictEqual({
          elu: {
            active: {
              history: expect.any(CircularBuffer),
            },
            idle: {
              history: expect.any(CircularBuffer),
            },
          },
          runTime: {
            history: expect.any(CircularBuffer),
          },
          tasks: {
            executed: expect.any(Number),
            executing: 0,
            failed: 0,
            queued: 0,
            sequentiallyStolen: 0,
            stolen: 0,
          },
          waitTime: {
            history: expect.any(CircularBuffer),
          },
        })
        expect(
          workerNode.getTaskFunctionWorkerUsage(taskFunctionProperties.name)
            .tasks.executed
        ).toBeGreaterThan(0)
      }
      expect(
        workerNode.getTaskFunctionWorkerUsage(DEFAULT_TASK_NAME)
      ).toStrictEqual(
        workerNode.getTaskFunctionWorkerUsage(
          workerNode.info.taskFunctionsProperties[1].name
        )
      )
    }
    await pool.destroy()
  })

  it('Verify sendKillMessageToWorker()', async () => {
    const pool = new DynamicClusterPool(
      Math.floor(numberOfWorkers / 2),
      numberOfWorkers,
      './tests/worker-files/cluster/testWorker.mjs'
    )
    const workerNodeKey = 0
    await expect(
      pool.sendKillMessageToWorker(workerNodeKey)
    ).resolves.toBeUndefined()
    await pool.destroy()
  })

  it('Verify sendTaskFunctionOperationToWorker()', async () => {
    const pool = new DynamicClusterPool(
      Math.floor(numberOfWorkers / 2),
      numberOfWorkers,
      './tests/worker-files/cluster/testWorker.mjs'
    )
    const workerNodeKey = 0
    await expect(
      pool.sendTaskFunctionOperationToWorker(workerNodeKey, {
        taskFunction: (() => {}).toString(),
        taskFunctionOperation: 'add',
        taskFunctionProperties: { name: 'empty' },
      })
    ).resolves.toBe(true)
    expect(
      pool.workerNodes[workerNodeKey].info.taskFunctionsProperties
    ).toStrictEqual([
      { name: DEFAULT_TASK_NAME },
      { name: 'test' },
      { name: 'empty' },
    ])
    await pool.destroy()
  })

  it('Verify sendTaskFunctionOperationToWorkers()', async () => {
    const pool = new DynamicClusterPool(
      Math.floor(numberOfWorkers / 2),
      numberOfWorkers,
      './tests/worker-files/cluster/testWorker.mjs'
    )
    await expect(
      pool.sendTaskFunctionOperationToWorkers({
        taskFunction: (() => {}).toString(),
        taskFunctionOperation: 'add',
        taskFunctionProperties: { name: 'empty' },
      })
    ).resolves.toBe(true)
    for (const workerNode of pool.workerNodes) {
      expect(workerNode.info.taskFunctionsProperties).toStrictEqual([
        { name: DEFAULT_TASK_NAME },
        { name: 'test' },
        { name: 'empty' },
      ])
    }
    await pool.destroy()
  })
})
