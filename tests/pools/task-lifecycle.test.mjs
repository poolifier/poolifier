import { once } from 'node:events'
import { MessageChannel } from 'node:worker_threads'
import { describe, expect, it, vi } from 'vitest'

import {
  FixedClusterPool,
  FixedThreadPool,
  PoolEvents,
} from '../../lib/index.mjs'
import { bounded, waitForMessage } from '../test-utils.cjs'

const workerFile = './tests/worker-files/thread/taskLifecycleWorker.mjs'
const ready = pool => bounded(once(pool.emitter, PoolEvents.ready))

const release = gate => {
  Atomics.store(new Int32Array(gate), 0, 1)
  Atomics.notify(new Int32Array(gate), 0)
}

const settle = promise =>
  promise.then(
    value => ({ value }),
    error => ({ error })
  )

const queueOptions = {
  enableTasksQueue: true,
  tasksQueueOptions: {
    concurrency: 1,
    tasksStealingOnBackPressure: false,
    taskStealing: false,
  },
}

describe('Task lifecycle regressions', () => {
  it.each([
    ['thread', false, FixedThreadPool],
    ['thread', true, FixedThreadPool],
    ['cluster', true, FixedClusterPool],
  ])(
    'preserves operations through an existing protected override (%s, queued: %s)',
    async (workerType, queued, Pool) => {
      const pool = new Pool(
        1,
        workerType === 'thread'
          ? workerFile
          : './tests/worker-files/cluster/legacyTaskFunctionWorker.mjs',
        workerType === 'thread'
          ? {
              workerOptions: {
                workerData: {
                  legacyTaskFunctionMessages: true,
                  queuedTaskFunctionOperations: queued,
                },
              },
            }
          : undefined
      )
      try {
        await ready(pool)
        await expect(
          bounded(pool.addTaskFunction('runtime', data => ({ runtime: data })))
        ).resolves.toBe(true)
        await expect(
          bounded(pool.setDefaultTaskFunction('runtime'))
        ).resolves.toBe(true)
        expect(await bounded(pool.execute('selected'))).toEqual({
          runtime: 'selected',
        })
        await expect(
          bounded(pool.setDefaultTaskFunction('missing'))
        ).rejects.toBeInstanceOf(Error)
        await bounded(pool.addTaskFunction('fallback', data => data))
        await bounded(pool.setDefaultTaskFunction('fallback'))
        await expect(bounded(pool.removeTaskFunction('runtime'))).resolves.toBe(
          true
        )
        expect(pool.hasTaskFunction('runtime')).toBe(false)
      } finally {
        await bounded(pool.destroy())
      }
    }
  )

  it.each([
    ['thread', 'add', FixedThreadPool],
    ['thread', 'default', FixedThreadPool],
    ['thread', 'remove', FixedThreadPool],
    ['cluster', 'add', FixedClusterPool],
    ['cluster', 'default', FixedClusterPool],
    ['cluster', 'remove', FixedClusterPool],
  ])(
    'rejects an uncorrelated %s/%s acknowledgement without blocking later changes',
    async (workerType, operation, Pool) => {
      const pool = new Pool(
        1,
        workerType === 'thread'
          ? workerFile
          : './tests/worker-files/cluster/legacyTaskFunctionWorker.mjs',
        workerType === 'thread'
          ? {
              workerOptions: {
                workerData: {
                  legacyTaskFunctionMessages: true,
                  queuedTaskFunctionOperations: true,
                  statusOnlyTaskFunctionOperation: operation,
                },
              },
            }
          : { env: { POOLIFIER_TEST_STATUS_ONLY_OPERATION: operation } }
      )
      const pending = []
      const errors = []
      pool.emitter.on(PoolEvents.error, error => errors.push(error))
      try {
        await ready(pool)
        const worker = pool.workerNodes[0].worker
        if (operation !== 'add') {
          await bounded(pool.addTaskFunction('runtime', () => 42))
          await bounded(pool.addTaskFunction('healthy', data => data))
        }
        const change =
          operation === 'add'
            ? pool.addTaskFunction('runtime', () => 42)
            : operation === 'default'
              ? pool.setDefaultTaskFunction('runtime')
              : pool.removeTaskFunction('runtime')
        const failed = settle(change)
        pending.push(failed)
        const following = settle(
          operation === 'add'
            ? pool.addTaskFunction('next', () => 43)
            : operation === 'default'
              ? pool.setDefaultTaskFunction('healthy')
              : pool.removeTaskFunction('healthy')
        )
        pending.push(following)
        expect((await bounded(failed)).error).toBeInstanceOf(Error)
        expect(await bounded(following)).toEqual({ value: true })
        expect(pool.workerNodes[0].worker).toBe(worker)
        if (operation === 'add') {
          expect(await bounded(pool.execute({}, 'runtime'))).toBe(42)
          expect(await bounded(pool.execute({}, 'next'))).toBe(43)
        } else if (operation === 'default') {
          expect(await bounded(pool.execute({ selected: true }))).toEqual({
            selected: true,
          })
        } else {
          expect(pool.hasTaskFunction('runtime')).toBe(false)
          expect(pool.hasTaskFunction('healthy')).toBe(false)
          await bounded(pool.addTaskFunction('next', () => 43))
          expect(await bounded(pool.execute({}, 'next'))).toBe(43)
        }
        expect(errors).toEqual([])
      } finally {
        await bounded(pool.destroy())
        await bounded(Promise.allSettled(pending))
      }
    }
  )

  it('waits for every cohort target after an uncorrelated acknowledgement', async () => {
    const replayGates = [new SharedArrayBuffer(4), new SharedArrayBuffer(4)]
    const replayCounter = new SharedArrayBuffer(4)
    const blocked = new Map()
    const allBlocked = Promise.withResolvers()
    let created = 0
    const pool = new FixedThreadPool(2, workerFile, {
      messageHandler: message => {
        if (message.replayBlocked) {
          blocked.set(message.workerId, message.replayGeneration)
          if (blocked.size === 2) allBlocked.resolve()
        }
      },
      workerOptions: {
        get workerData () {
          return {
            asyncReplay: true,
            legacyTaskFunctionMessages: true,
            queuedTaskFunctionOperations: true,
            replayCounter,
            replayGates,
            ...(created++ === 0 && {
              statusOnlyTaskFunctionOperation: 'add',
            }),
          }
        },
      },
    })
    let change
    try {
      await ready(pool)
      const [first, second] = pool.workerNodes
      const acknowledged = waitForMessage(
        first.messageChannel.port1,
        message => message.taskFunctionOperationStatus != null
      )
      let completed = false
      change = settle(pool.addTaskFunction('runtime', () => 42)).then(
        result => {
          completed = true
          return result
        }
      )
      await bounded(allBlocked.promise)
      release(replayGates[blocked.get(first.info.id)])
      await bounded(acknowledged)
      expect(await bounded(pool.execute({ barrier: true }, 'echo'))).toEqual({
        barrier: true,
      })
      expect(completed).toBe(false)
      release(replayGates[blocked.get(second.info.id)])
      expect((await bounded(change)).error).toBeInstanceOf(Error)
      expect(await bounded(pool.execute({}, 'runtime'))).toBe(42)
      await bounded(pool.addTaskFunction('next', () => 43))
      expect(await bounded(pool.execute({}, 'next'))).toBe(43)
    } finally {
      replayGates.forEach(release)
      await bounded(pool.destroy())
      await bounded(Promise.allSettled([change]))
    }
  })

  it.each([false, true])(
    'does not let a delayed override acknowledgement complete a later operation (queued: %s)',
    async queued => {
      const replayGate = new SharedArrayBuffer(4)
      const duplicateAckGate = new SharedArrayBuffer(4)
      release(replayGate)
      const blocked = Promise.withResolvers()
      const duplicate = Promise.withResolvers()
      const pool = new FixedThreadPool(1, workerFile, {
        messageHandler: message => {
          if (message.replayBlocked) blocked.resolve()
          if (message.duplicateSent) duplicate.resolve()
        },
        workerOptions: {
          workerData: {
            asyncReplay: true,
            duplicateAckGate,
            legacyTaskFunctionMessages: true,
            queuedTaskFunctionOperations: queued,
            replayGate,
          },
        },
      })
      let change
      try {
        await ready(pool)
        await bounded(pool.addTaskFunction('first', () => 'first'))
        Atomics.store(new Int32Array(replayGate), 0, 0)
        let completed = false
        change = pool
          .addTaskFunction('second', () => 'second')
          .then(result => {
            completed = true
            return result
          })
        await bounded(blocked.promise)
        release(duplicateAckGate)
        await bounded(duplicate.promise)
        expect(await bounded(pool.execute({ barrier: true }, 'echo'))).toEqual({
          barrier: true,
        })
        expect(completed).toBe(false)
        expect(pool.hasTaskFunction('second')).toBe(false)
        release(replayGate)
        expect(await bounded(change)).toBe(true)
        expect(await bounded(pool.execute({}, 'second'))).toBe('second')
      } finally {
        release(duplicateAckGate)
        release(replayGate)
        if (change != null) await bounded(settle(change))
        await bounded(pool.destroy())
      }
    }
  )

  it('preserves a non-thenable result from an abortable synchronous task', async () => {
    const pool = new FixedThreadPool(1, workerFile)
    try {
      await ready(pool)
      await bounded(
        pool.addTaskFunction('guardedResult', () => {
          let reads = 0
          return Object.defineProperty({ ok: true }, 'then', {
            get () {
              if (++reads > 2) throw new Error('Repeated result assimilation')
              return undefined
            },
          })
        })
      )
      expect(
        await bounded(
          pool.execute({}, 'guardedResult', new AbortController().signal)
        )
      ).toEqual({ ok: true })
      expect(await bounded(pool.execute({ recovered: true }, 'echo'))).toEqual({
        recovered: true,
      })
    } finally {
      await bounded(pool.destroy())
    }
  })

  it.each([false, true])(
    'does not reassimilate an ordinary native promise result (async: %s)',
    async asyncCallable => {
      const pool = new FixedThreadPool(1, workerFile)
      try {
        await ready(pool)
        const task = async () => {
          let reads = 0
          return Object.defineProperty({ ok: true }, 'then', {
            get () {
              if (++reads > 1) throw new Error('Repeated result assimilation')
              return undefined
            },
          })
        }
        await bounded(
          pool.addTaskFunction(
            'native',
            asyncCallable
              ? task
              : () => {
                  let reads = 0
                  return Promise.resolve(
                    Object.defineProperty({ ok: true }, 'then', {
                      get () {
                        if (++reads > 1) {
                          throw new Error('Repeated result assimilation')
                        }
                        return undefined
                      },
                    })
                  )
                }
          )
        )
        expect(await bounded(pool.execute({}, 'native'))).toEqual({ ok: true })
        expect(
          await bounded(pool.execute({ recovered: true }, 'echo'))
        ).toEqual({
          recovered: true,
        })
      } finally {
        await bounded(pool.destroy())
      }
    }
  )

  it('reads a decorated native then getter once even when it returns the native method', async () => {
    const pool = new FixedThreadPool(1, workerFile)
    try {
      await ready(pool)
      await bounded(
        pool.addTaskFunction('decoratedNative', () => {
          let reads = 0
          return Object.defineProperty(Promise.resolve(42), 'then', {
            get () {
              if (++reads > 1) throw new Error('Repeated native then access')
              return Promise.prototype.then
            },
          })
        })
      )
      expect(await bounded(pool.execute({}, 'decoratedNative'))).toBe(42)
    } finally {
      await bounded(pool.destroy())
    }
  })

  it.each([false, true])(
    'reports synchronous invocation failure from an async callable (abortable: %s)',
    async abortable => {
      const pool = new FixedThreadPool(1, workerFile, {
        restartWorkerOnError: false,
      })
      const unexpected = []
      const failures = []
      pool.emitter.on(PoolEvents.error, error => unexpected.push(error))
      pool.emitter.on(PoolEvents.taskError, error => failures.push(error))
      try {
        await ready(pool)
        const worker = pool.workerNodes[0].worker
        const signal = abortable ? new AbortController().signal : undefined
        await expect(
          bounded(pool.execute({}, 'proxyFailure', signal))
        ).rejects.toThrow('Proxy task failure')
        expect(unexpected).toEqual([])
        expect(failures).toEqual([
          expect.objectContaining({ message: 'Proxy task failure' }),
        ])
        expect(await bounded(pool.execute({}, 'proxyFailure', signal))).toBe(2)
        expect(pool.workerNodes[0].worker).toBe(worker)
        expect(pool.info.executingTasks).toBe(0)
      } finally {
        await bounded(pool.destroy())
      }
    }
  )

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    'forwards ACK transport errors (sync: %s, cleanup failure: %s)',
    async (syncCleanup, failCleanup) => {
      const pool = new FixedThreadPool(1, workerFile, {
        workerOptions: {
          execArgv: ['--unhandled-rejections=warn'],
          workerData: {
            failAckSend: failCleanup ? 'failure' : 'success',
            failCleanup,
            syncCleanup,
          },
        },
      })
      const errors = []
      const failed = Promise.withResolvers()
      pool.emitter.on(PoolEvents.error, error => {
        errors.push(error)
        failed.resolve(error)
      })
      let destruction
      try {
        await ready(pool)
        const worker = pool.workerNodes[0].worker
        const exited = new Promise(resolve => worker.once('exit', resolve))
        destruction = pool.destroy()
        expect(await bounded(failed.promise)).toMatchObject({
          message: 'Kill ACK transport failed',
        })
        await bounded(exited)
        await bounded(destruction)
        expect(errors).toEqual([
          expect.objectContaining({ message: 'Kill ACK transport failed' }),
        ])
      } finally {
        if (destruction != null) await bounded(destruction)
        if (pool.started) await bounded(pool.destroy())
      }
    }
  )

  it.each([
    [
      'sync',
      data => {
        structuredClone(data.buffer, { transfer: [data.buffer] })
        throw new Error('Detached input failure')
      },
    ],
    [
      'promise',
      data => {
        structuredClone(data.buffer, { transfer: [data.buffer] })
        return Promise.reject(new Error('Detached input failure'))
      },
    ],
    [
      'async',
      async data => {
        structuredClone(data.buffer, { transfer: [data.buffer] })
        throw new Error('Detached input failure')
      },
    ],
  ])(
    'reports %s failure after input is detached inside the worker',
    async (_kind, fn) => {
      const pool = new FixedThreadPool(1, workerFile, {
        restartWorkerOnError: false,
      })
      const failures = []
      pool.emitter.on(PoolEvents.taskError, error => failures.push(error))
      const unexpected = []
      pool.emitter.on(PoolEvents.error, error => unexpected.push(error))
      try {
        await ready(pool)
        await bounded(pool.addTaskFunction('detachedFailure', fn))
        const data = { buffer: new ArrayBuffer(8) }
        await expect(
          bounded(pool.execute(data, 'detachedFailure'))
        ).rejects.toThrow('Detached input failure')
        expect(failures).toEqual([
          expect.objectContaining({
            error: expect.objectContaining({
              message: 'Detached input failure',
            }),
          }),
        ])
        expect(failures[0].data).toBeUndefined()
        expect(unexpected).toEqual([])
        expect(data.buffer.byteLength).toBe(8)
        expect(pool.info.executingTasks).toBe(0)
        expect(
          await bounded(pool.execute({ recovered: true }, 'echo'))
        ).toEqual({
          recovered: true,
        })
      } finally {
        await Promise.all(pool.workerNodes.map(node => node.worker.terminate()))
        await bounded(pool.destroy())
      }
    }
  )

  it('settles every dispatched task when error reporting itself cannot be cloned', async () => {
    const pool = new FixedThreadPool(1, workerFile, {
      restartWorkerOnError: false,
      workerOptions: { execArgv: ['--unhandled-rejections=warn'] },
    })
    const gate = new SharedArrayBuffer(4)
    const tasks = []
    try {
      await ready(pool)
      await bounded(
        pool.addTaskFunction('reportFailure', () =>
          Promise.reject(
            new Error('Error reporting failure', { cause: () => 0 })
          )
        )
      )
      const worker = pool.workerNodes[0].worker
      const entered = waitForMessage(worker, message => message.started)
      tasks.push(settle(pool.execute({ gate }, 'hold')))
      await bounded(entered)
      const failed = new Promise(resolve =>
        pool.emitter.once(PoolEvents.error, resolve)
      )
      const exited = new Promise(resolve => worker.once('exit', resolve))
      tasks.push(settle(pool.execute({}, 'reportFailure')))
      await bounded(failed)
      const results = await bounded(Promise.all(tasks))
      for (const result of results) expect(result.error).toBeInstanceOf(Error)
      await bounded(exited)
      expect(pool.info.executingTasks).toBe(0)
    } finally {
      release(gate)
      await bounded(pool.destroy())
    }
  })

  it.each([new Error('Original queued cancellation'), 'Queued cancellation'])(
    'preserves the queued abort reason: %s',
    async reason => {
      const pool = new FixedThreadPool(1, workerFile, queueOptions)
      const gate = new SharedArrayBuffer(4)
      const tasks = []
      try {
        await ready(pool)
        const started = waitForMessage(
          pool.workerNodes[0].worker,
          message => message.started
        )
        tasks.push(settle(pool.execute({ gate }, 'hold')))
        await bounded(started)
        const controller = new AbortController()
        const cancelled = settle(pool.execute({}, 'echo', controller.signal))
        tasks.push(cancelled)
        controller.abort(reason)
        const { error } = await bounded(cancelled)
        expect(error.message).toBe(
          reason instanceof Error ? reason.message : reason
        )
        if (reason instanceof Error) {
          expect(error).toBe(reason)
        }
        expect(pool.info.queuedTasks).toBe(0)
        expect(pool.promiseResponseMap.size).toBe(1)
      } finally {
        release(gate)
        await bounded(Promise.all(tasks))
        await bounded(pool.destroy())
      }
    }
  )

  it('rejects an already aborted task without dispatching it', async () => {
    const messages = []
    const pool = new FixedThreadPool(1, workerFile, {
      messageHandler: message => messages.push(message),
    })
    try {
      await ready(pool)
      const controller = new AbortController()
      const reason = new Error('Already aborted')
      controller.abort(reason)
      const result = await bounded(
        settle(pool.execute({ ran: true }, 'echo', controller.signal))
      )
      expect(result.error).toBe(reason)
      expect(await bounded(pool.execute({ barrier: true }, 'echo'))).toEqual({
        barrier: true,
      })
      expect(messages.filter(message => message.started)).toHaveLength(1)
      expect(pool.info.executedTasks).toBe(1)
      expect(pool.promiseResponseMap.size).toBe(0)
    } finally {
      await bounded(pool.destroy())
    }
  })

  it.each(['hold', 'promiseHold'])(
    'can abort a running promise task (%s)',
    async name => {
      const pool = new FixedThreadPool(1, workerFile)
      const gate = new SharedArrayBuffer(4)
      let running
      try {
        await ready(pool)
        const started = waitForMessage(
          pool.workerNodes[0].worker,
          message => message.started
        )
        const controller = new AbortController()
        running = settle(pool.execute({ gate }, name, controller.signal))
        await bounded(started)
        const reason = new Error('Cancel running task')
        controller.abort(reason)
        expect((await bounded(running)).error).toBe(reason)
        expect(pool.promiseResponseMap.size).toBe(0)
        expect(pool.info.executingTasks).toBe(0)
      } finally {
        release(gate)
        await bounded(running)
        await bounded(pool.destroy())
      }
    }
  )

  it('checks initial cancellation before cloning task data or selecting a worker', async () => {
    const pool = new FixedThreadPool(1, workerFile)
    const controller = new AbortController()
    const reason = new Error('Cancelled before submission')
    controller.abort(reason)
    const data = (async function * () {
      yield 'not cloneable'
    })()
    try {
      await ready(pool)
      const result = await settle(pool.execute(data, 'echo', controller.signal))
      expect(result.error).toBe(reason)
      await expect(
        pool.mapExecute([{}], 'echo', [controller.signal])
      ).rejects.toBe(reason)
      expect(pool.info.executedTasks).toBe(0)
      expect(pool.promiseResponseMap.size).toBe(0)
    } finally {
      await data.return()
      await bounded(pool.destroy())
    }
  })

  it('honors batch cancellation even when a subclass uses the helper name', async () => {
    class CustomPool extends FixedThreadPool {
      normalizeMapExecuteAbortSignals () {
        return []
      }
    }
    const pool = new CustomPool(1, workerFile)
    const reason = new Error('Cancelled before batch submission')
    try {
      await ready(pool)
      await expect(
        pool.mapExecute([{}], 'echo', [AbortSignal.abort(reason)])
      ).rejects.toBe(reason)
    } finally {
      await bounded(pool.destroy())
    }
  })

  it('dispatches queued tasks even when a subclass uses the helper name', async () => {
    class CustomPool extends FixedThreadPool {
      dispatchQueuedTaskAfterCompletion () {
        return undefined
      }
    }
    const pool = new CustomPool(1, workerFile, queueOptions)
    const gate = new SharedArrayBuffer(4)
    const controller = new AbortController()
    try {
      await ready(pool)
      const held = settle(pool.execute({ gate }, 'hold'))
      const data = { queued: true }
      const queued = settle(pool.execute(data, 'echo', controller.signal))
      expect(pool.workerNodes[0].tasksQueue.size).toBe(1)
      release(gate)
      expect(await bounded(held)).toStrictEqual({ value: 'released' })
      expect(await bounded(queued)).toStrictEqual({ value: data })
    } finally {
      release(gate)
      controller.abort()
      await bounded(pool.destroy())
    }
  })

  it('consumes a one-shot abort signal iterable exactly once', async () => {
    const pool = new FixedThreadPool(1, workerFile)
    try {
      await ready(pool)
      const controller = new AbortController()
      const signals = (function * () {
        yield new AbortController().signal
        yield controller.signal
      })()
      expect(
        await bounded(pool.mapExecute([{ id: 1 }, { id: 2 }], 'echo', signals))
      ).toEqual([{ id: 1 }, { id: 2 }])
    } finally {
      await bounded(pool.destroy())
    }
  })

  it('validates a one-shot signal iterable before dispatching any tasks', async () => {
    const pool = new FixedThreadPool(1, workerFile)
    try {
      await ready(pool)
      const signals = (function * () {
        yield new AbortController().signal
        yield undefined
      })()
      await expect(pool.mapExecute([{}, {}], 'echo', signals)).rejects.toThrow(
        'abortSignals argument must be an iterable of AbortSignal'
      )
      expect(pool.info.executedTasks).toBe(0)
    } finally {
      await bounded(pool.destroy())
    }
  })

  it('rejects an invalid batch signal before checking the batch length', async () => {
    const pool = new FixedThreadPool(1, workerFile)
    try {
      await ready(pool)
      const { error } = await settle(
        pool.mapExecute([{}], 'echo', [new AbortController().signal, undefined])
      )
      expect(error).toBeInstanceOf(TypeError)
      expect(error.message).toBe(
        'abortSignals argument must be an iterable of AbortSignal'
      )
    } finally {
      await bounded(pool.destroy())
    }
  })

  it.each([false, true])(
    'settles promise-returning functions (abortable: %s)',
    async abortable => {
      const pool = new FixedThreadPool(1, workerFile)
      try {
        await ready(pool)
        const signal = abortable ? new AbortController().signal : undefined
        expect(
          await bounded(pool.execute({ ok: true }, 'promiseEcho', signal))
        ).toEqual({
          data: { ok: true },
          executions: 1,
        })
        await expect(
          bounded(pool.execute({}, 'promiseFailure', signal))
        ).rejects.toThrow('Promise task failure')
        expect(pool.promiseResponseMap.size).toBe(0)
        expect(pool.info.executingTasks).toBe(0)
      } finally {
        await bounded(pool.destroy())
      }
    }
  )

  it.each([false, true])(
    'settles foreign promise results and rejections (abortable: %s)',
    async abortable => {
      const pool = new FixedThreadPool(1, workerFile)
      try {
        await ready(pool)
        await pool.addTaskFunction('foreign', data =>
          process
            .getBuiltinModule('node:vm')
            .runInNewContext('Promise.resolve(data)', { data })
        )
        await pool.addTaskFunction('foreignFailure', () =>
          process
            .getBuiltinModule('node:vm')
            .runInNewContext(
              'Promise.reject(new Error("Foreign task failure"))'
            )
        )
        const signal = abortable ? new AbortController().signal : undefined
        expect(
          await bounded(pool.execute({ foreign: true }, 'foreign', signal))
        ).toEqual({
          foreign: true,
        })
        await expect(
          bounded(pool.execute({}, 'foreignFailure', signal))
        ).rejects.toThrow('Foreign task failure')
      } finally {
        await bounded(pool.destroy())
      }
    }
  )

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    'assimilates decorated promises independently of then return values (async: %s, abortable: %s)',
    async (asyncCallable, abortable) => {
      const pool = new FixedThreadPool(1, workerFile)
      try {
        await ready(pool)
        if (!asyncCallable) {
          await pool.addTaskFunction('decorated', data => {
            const promise = data.fail
              ? Promise.reject(new Error('Decorated task failure'))
              : Promise.resolve(42)
            const originalThen = promise.then
            let reads = 0
            Object.defineProperty(promise, 'then', {
              get () {
                if (++reads > 1) throw new Error('Repeated then access')
                return function (resolve, reject) {
                  originalThen.call(this, resolve, reject)
                }
              },
            })
            return promise
          })
        }
        const name = asyncCallable ? 'proxyPromise' : 'decorated'
        const signal = abortable ? new AbortController().signal : undefined
        expect(await bounded(pool.execute({}, name, signal))).toBe(42)
        await expect(
          bounded(pool.execute({ fail: true }, name, signal))
        ).rejects.toThrow('Decorated task failure')
        expect(
          await bounded(pool.execute({ recovered: true }, 'echo'))
        ).toEqual({
          recovered: true,
        })
      } finally {
        await bounded(pool.destroy())
      }
    }
  )

  it.each([false, true])(
    'uses thenable receivers and reads callable then getters once (abortable: %s)',
    async abortable => {
      const pool = new FixedThreadPool(1, workerFile)
      try {
        await ready(pool)
        await pool.addTaskFunction('thenable', () => {
          const result = {
            reads: 0,
            get then () {
              if (++this.reads > 1) throw new Error('Then getter read twice')
              const then = function (resolve) {
                resolve({ reads: this.reads, sameReceiver: this === result })
              }
              Object.setPrototypeOf(then, null)
              for (const name of ['apply', 'bind', 'call']) {
                Object.defineProperty(then, name, {
                  get () {
                    throw new Error('Unexpected callable property access')
                  },
                })
              }
              return then
            },
          }
          return result
        })
        await pool.addTaskFunction('badThen', () => ({
          get then () {
            throw new Error('Then getter failure')
          },
        }))
        await pool.addTaskFunction('throwingThen', () => ({
          then () {
            throw new Error('Then invocation failure')
          },
        }))
        await pool.addTaskFunction('nativeAssimilation', () => {
          const original = globalThis.queueMicrotask
          globalThis.queueMicrotask = () => {
            throw new Error('Unexpected global microtask scheduling')
          }
          setImmediate(() => {
            globalThis.queueMicrotask = original
          })
          return { then: resolve => resolve('settled') }
        })
        const signal = abortable ? new AbortController().signal : undefined
        expect(await bounded(pool.execute({}, 'thenable', signal))).toEqual({
          reads: 1,
          sameReceiver: true,
        })
        await expect(
          bounded(pool.execute({}, 'badThen', signal))
        ).rejects.toThrow('Then getter failure')
        await expect(
          bounded(pool.execute({}, 'throwingThen', signal))
        ).rejects.toThrow('Then invocation failure')
        await expect(
          bounded(pool.execute({}, 'nativeAssimilation', signal))
        ).resolves.toBe('settled')
        expect(await bounded(pool.execute({ next: true }, 'echo'))).toEqual({
          next: true,
        })
      } finally {
        await bounded(pool.destroy())
      }
    }
  )

  it('preserves active cancellation while a foreign promise remains pending', async () => {
    const pool = new FixedThreadPool(1, workerFile)
    const gate = new SharedArrayBuffer(4)
    let running
    try {
      await ready(pool)
      await pool.addTaskFunction('foreignHold', ({ gate }) =>
        process
          .getBuiltinModule('node:vm')
          .runInNewContext(
            'new Promise(resolve => { port.postMessage({ started: true }); Atomics.waitAsync(new Int32Array(gate), 0, 0).value.then(() => resolve("released")) })',
            {
              gate,
              port: process.getBuiltinModule('node:worker_threads').parentPort,
            }
          )
      )
      const entered = waitForMessage(
        pool.workerNodes[0].worker,
        message => message.started
      )
      const controller = new AbortController()
      running = settle(pool.execute({ gate }, 'foreignHold', controller.signal))
      await bounded(entered)
      const reason = new Error('Cancel foreign promise')
      controller.abort(reason)
      expect((await bounded(running)).error).toBe(reason)
      expect(pool.info.executingTasks).toBe(0)
    } finally {
      release(gate)
      await bounded(running)
      await bounded(pool.destroy())
    }
  })

  it.each([
    ['failure', false, 'Expected task failure'],
    ['failure', true, 'Expected task failure'],
    ['syncFailure', false, 'Expected task failure'],
    ['closedFailure', false, 'Expected task failure'],
    ['absent', false, "Task function 'absent' not found"],
  ])(
    'reports transferred-port errors (%s, abortable: %s)',
    async (name, abortable, message) => {
      const pool = new FixedThreadPool(1, workerFile)
      const channel = new MessageChannel()
      const data = { port: channel.port2 }
      const errors = []
      pool.emitter.on(PoolEvents.taskError, error => errors.push(error))
      try {
        await ready(pool)
        const signal = abortable ? new AbortController().signal : undefined
        await expect(
          bounded(pool.execute(data, name, signal, [channel.port2]))
        ).rejects.toThrow(message)
        expect(errors).toHaveLength(1)
        expect(errors[0].data).toBe(data)
        expect(errors[0].name).toBe(name)
        expect(errors[0].message).toBe(message)
        expect(await bounded(pool.execute({ usable: true }, 'echo'))).toEqual({
          usable: true,
        })
        expect(pool.promiseResponseMap.size).toBe(0)
        expect(pool.info.executingTasks).toBe(0)
      } finally {
        channel.port1.close()
        channel.port2.close()
        await bounded(pool.destroy())
      }
    }
  )

  it('preserves worker-mutated error data for tasks without transfers', async () => {
    const pool = new FixedThreadPool(1, workerFile)
    const data = { input: true }
    const errors = []
    pool.emitter.on(PoolEvents.taskError, error => errors.push(error))
    try {
      await ready(pool)
      await expect(
        bounded(pool.execute(data, 'mutatedFailure'))
      ).rejects.toThrow('Expected task failure')
      expect(errors[0].data).toEqual({ input: true, workerMutation: true })
      expect(data).toEqual({ input: true })
    } finally {
      await bounded(pool.destroy())
    }
  })

  it('ignores inherited original input when reporting an ordinary task error', async () => {
    const pool = new FixedThreadPool(1, workerFile)
    const errors = []
    pool.emitter.on(PoolEvents.taskError, error => errors.push(error))
    try {
      await ready(pool)
      // eslint-disable-next-line no-extend-native
      Object.defineProperty(Object.prototype, 'originalData', {
        configurable: true,
        value: 'inherited sentinel',
      })
      await expect(
        bounded(pool.execute({ input: true }, 'mutatedFailure'))
      ).rejects.toThrow('Expected task failure')
      expect(errors[0].data).toEqual({ input: true, workerMutation: true })
      expect(pool.promiseResponseMap.size).toBe(0)
    } finally {
      Reflect.deleteProperty(Object.prototype, 'originalData')
      await bounded(pool.destroy())
    }
  })

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    'snapshots a queued transfer list (batch: %s, initially nonempty: %s)',
    async (batch, initiallyNonempty) => {
      const pool = new FixedThreadPool(1, workerFile, queueOptions)
      const gate = new SharedArrayBuffer(4)
      const data = { input: true }
      const buffer = new ArrayBuffer(8)
      const transferList = initiallyNonempty ? [buffer] : []
      const errors = []
      pool.emitter.on(PoolEvents.taskError, error => errors.push(error))
      let held
      let failure
      try {
        await ready(pool)
        const started = waitForMessage(
          pool.workerNodes[0].worker,
          message => message.started
        )
        held = settle(pool.execute({ gate }, 'hold'))
        await bounded(started)
        failure = settle(
          batch
            ? pool.mapExecute([data], 'mutatedFailure', undefined, transferList)
            : pool.execute(data, 'mutatedFailure', undefined, transferList)
        )
        if (initiallyNonempty) transferList.length = 0
        else transferList.push(buffer)
        release(gate)
        expect((await bounded(failure)).error.message).toBe(
          'Expected task failure'
        )
        expect(buffer.byteLength).toBe(initiallyNonempty ? 0 : 8)
        expect(errors[0].data).toEqual(
          initiallyNonempty ? data : { input: true, workerMutation: true }
        )
      } finally {
        release(gate)
        await bounded(Promise.all([held, failure]))
        await bounded(pool.destroy())
      }
    }
  )

  it.each([
    ['local', false],
    ['local', true],
    ['foreign', false],
    ['foreign', true],
    ['decorated', false],
    ['decorated', true],
  ])(
    'receives the async kill acknowledgement (mode: %s, failure: %s)',
    async (mode, failCleanup) => {
      const pool = new FixedThreadPool(1, workerFile, {
        workerOptions: {
          workerData: {
            decoratedCleanup: mode === 'decorated',
            failCleanup,
            foreignCleanup: mode === 'foreign',
          },
        },
      })
      const errors = []
      pool.emitter.on(PoolEvents.error, error => errors.push(error))
      try {
        await ready(pool)
        const acknowledgements = []
        pool.workerNodes[0].messageChannel.port1.on('message', message => {
          if (message.kill != null) acknowledgements.push(message.kill)
        })
        await bounded(pool.destroy())
        if (failCleanup) {
          expect(errors).toEqual([expect.any(Error)])
        } else {
          expect(errors).toEqual([])
        }
        expect(acknowledgements).toEqual([failCleanup ? 'failure' : 'success'])
      } finally {
        if (pool.started) await bounded(pool.destroy())
      }
    }
  )

  it.each([
    ['thread', FixedThreadPool],
    ['cluster', FixedClusterPool],
  ])(
    'correlates concurrent task-function operations (%s)',
    async (_workerType, Pool) => {
      const pool = new Pool(
        2,
        Pool === FixedThreadPool
          ? workerFile
          : './tests/worker-files/cluster/echoWorker.mjs'
      )
      try {
        await ready(pool)
        const [added, absent] = await bounded(
          Promise.all([
            settle(pool.addTaskFunction('added', data => data)),
            settle(pool.setDefaultTaskFunction('absent')),
          ])
        )
        expect(added.value).toBe(true)
        expect(absent.error?.message).toContain(
          "Task function operation 'default' failed"
        )
        expect(
          await bounded(pool.execute({ registered: true }, 'added'))
        ).toEqual({ registered: true })
        expect(await bounded(pool.setDefaultTaskFunction('added'))).toBe(true)
        expect(await bounded(pool.execute({ default: true }))).toEqual({
          default: true,
        })
      } finally {
        await bounded(pool.destroy())
      }
    }
  )

  it.each([
    ['thread', FixedThreadPool],
    ['cluster', FixedClusterPool],
  ])(
    'separates concurrent removals of the same function (%s)',
    async (_workerType, Pool) => {
      const pool = new Pool(
        2,
        Pool === FixedThreadPool
          ? workerFile
          : './tests/worker-files/cluster/echoWorker.mjs'
      )
      try {
        await ready(pool)
        await bounded(pool.addTaskFunction('removable', data => data))
        const [first, second] = await bounded(
          Promise.all([
            settle(pool.removeTaskFunction('removable')),
            settle(pool.removeTaskFunction('removable')),
          ])
        )
        expect(first.value).toBe(true)
        expect(second.error).toBeInstanceOf(Error)
        expect(pool.hasTaskFunction('removable')).toBe(false)
        expect(await bounded(pool.addTaskFunction('next', data => data))).toBe(
          true
        )
        expect(await bounded(pool.execute({ next: true }, 'next'))).toEqual({
          next: true,
        })
      } finally {
        await bounded(pool.destroy())
      }
    }
  )

  it.each([
    ['thread', FixedThreadPool],
    ['cluster', FixedClusterPool],
  ])(
    'replays runtime functions after native fixed-worker exit (%s)',
    async (_workerType, Pool) => {
      const pool = new Pool(
        1,
        Pool === FixedThreadPool
          ? workerFile
          : './tests/worker-files/cluster/echoWorker.mjs'
      )
      try {
        await ready(pool)
        await bounded(
          pool.addTaskFunction('runtime', data => ({ runtime: data }))
        )
        await bounded(
          pool.addTaskFunction('secondRuntime', data => ({ second: data }))
        )
        expect(await bounded(pool.execute('before', 'runtime'))).toEqual({
          runtime: 'before',
        })
        const previousWorker = pool.workerNodes[0].worker
        if (Pool === FixedThreadPool) {
          await previousWorker.terminate()
        } else {
          const exited = new Promise(resolve =>
            previousWorker.once('exit', resolve)
          )
          previousWorker.kill()
          await bounded(exited)
        }
        await vi.waitFor(
          () => {
            expect(pool.workerNodes).toHaveLength(1)
            expect(pool.workerNodes[0].worker).not.toBe(previousWorker)
            expect(pool.workerNodes[0].info.ready).toBe(true)
          },
          { timeout: 5000 }
        )
        expect(pool.workerNodes[0].worker).not.toBe(previousWorker)
        expect(await bounded(pool.execute('after', 'runtime'))).toEqual({
          runtime: 'after',
        })
        expect(await bounded(pool.execute('after', 'secondRuntime'))).toEqual({
          second: 'after',
        })
        expect(pool.hasTaskFunction('runtime')).toBe(true)
        expect(pool.hasTaskFunction('secondRuntime')).toBe(true)
      } finally {
        await bounded(pool.destroy())
      }
    }
  )
})
