import type { IPool } from '../pool.js'
import type { IWorker } from '../worker.js'

import { AbstractLeastTimeWorkerChoiceStrategy } from './abstract-least-time-worker-choice-strategy.js'
import {
  WorkerChoiceStrategies,
  type WorkerChoiceStrategy,
  type WorkerChoiceStrategyOptions,
} from './selection-strategies-types.js'

/**
 * Selects the worker with the least ELU.
 * @template Worker - Type of worker which manages the strategy.
 * @template Data - Type of data sent to the worker. This can only be structured-cloneable data.
 * @template Response - Type of execution response. This can only be structured-cloneable data.
 */
export class LeastEluWorkerChoiceStrategy<
  Worker extends IWorker,
  Data = unknown,
  Response = unknown
> extends AbstractLeastTimeWorkerChoiceStrategy<Worker, Data, Response> {
  /** @inheritDoc */
  public readonly name: WorkerChoiceStrategy = WorkerChoiceStrategies.LEAST_ELU

  /** @inheritDoc */
  public constructor (
    pool: IPool<Worker, Data, Response>,
    opts?: WorkerChoiceStrategyOptions
  ) {
    super(pool, 'elu', opts)
  }
}
