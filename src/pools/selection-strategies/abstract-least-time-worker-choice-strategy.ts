import type { IPool } from '../pool.js'
import type { IWorker, WorkerUsage } from '../worker.js'
import type {
  TaskStatisticsRequirements,
  WorkerChoiceStrategyOptions,
} from './selection-strategies-types.js'

import { DEFAULT_MEASUREMENT_STATISTICS_REQUIREMENTS } from '../utils.js'
import { AbstractWorkerChoiceStrategy } from './abstract-worker-choice-strategy.js'

const workTimeAggregateGetters = {
  elu: (usage: WorkerUsage): number | undefined => usage.elu.active.aggregate,
  runTime: (usage: WorkerUsage): number | undefined => usage.runTime.aggregate,
}

/**
 * Selects the worker with the lowest total wait and work time.
 * @template Worker - Type of worker which manages the strategy.
 * @template Data - Type of data sent to the worker. This can only be structured-cloneable data.
 * @template Response - Type of execution response. This can only be structured-cloneable data.
 */
export abstract class AbstractLeastTimeWorkerChoiceStrategy<
  Worker extends IWorker,
  Data = unknown,
  Response = unknown
> extends AbstractWorkerChoiceStrategy<Worker, Data, Response> {
  /** @inheritDoc */
  public override readonly taskStatisticsRequirements: TaskStatisticsRequirements

  private readonly getWorkTimeAggregate: (
    usage: WorkerUsage
  ) => number | undefined

  /**
   * Constructs a strategy that measures work by runtime or active ELU time.
   * @param pool - The pool instance.
   * @param measurement - The work time measurement.
   * @param opts - The worker choice strategy options.
   */
  protected constructor (
    pool: IPool<Worker, Data, Response>,
    measurement: keyof typeof workTimeAggregateGetters,
    opts?: WorkerChoiceStrategyOptions
  ) {
    super(pool, opts)
    this.taskStatisticsRequirements = Object.freeze({
      elu: {
        ...DEFAULT_MEASUREMENT_STATISTICS_REQUIREMENTS,
        aggregate: measurement === 'elu',
      },
      runTime: {
        ...DEFAULT_MEASUREMENT_STATISTICS_REQUIREMENTS,
        aggregate: measurement === 'runTime',
      },
      waitTime: {
        ...DEFAULT_MEASUREMENT_STATISTICS_REQUIREMENTS,
        aggregate: true,
      },
    })
    this.getWorkTimeAggregate = workTimeAggregateGetters[measurement]
    this.setTaskStatisticsRequirements(this.opts)
  }

  /** @inheritDoc */
  public choose (workerNodeKeysSet?: ReadonlySet<number>): number | undefined {
    this.setPreviousWorkerNodeKey(this.nextWorkerNodeKey)
    this.nextWorkerNodeKey =
      this.getMinimumScoreWorkerNodeKey(workerNodeKeysSet)
    return this.nextWorkerNodeKey
  }

  /** @inheritDoc */
  public remove (): boolean {
    return true
  }

  /** @inheritDoc */
  public reset (): boolean {
    return true
  }

  /** @inheritDoc */
  public update (): boolean {
    return true
  }

  /**
   * Selects the first eligible worker node with the lowest score.
   * @param workerNodeKeysSet - The worker node keys affinity set.
   * @returns The selected worker node key, or `undefined` if none is eligible.
   */
  private getMinimumScoreWorkerNodeKey (
    workerNodeKeysSet?: ReadonlySet<number>
  ): number | undefined {
    if (workerNodeKeysSet?.size === 0) {
      return undefined
    }
    if (workerNodeKeysSet?.size === 1) {
      return this.getSingleWorkerNodeKey(workerNodeKeysSet)
    }
    const { workerNodes } = this.pool
    let minWorkerNodeKey: number | undefined
    let minScore = Infinity
    for (
      let workerNodeKey = 0;
      workerNodeKey < workerNodes.length;
      workerNodeKey++
    ) {
      if (!this.isWorkerNodeEligible(workerNodeKey, workerNodeKeysSet)) {
        continue
      }
      const { usage } = workerNodes[workerNodeKey]
      const score =
        (usage.waitTime.aggregate ?? 0) +
        (this.getWorkTimeAggregate(usage) ?? 0)
      if (minWorkerNodeKey == null || score < minScore) {
        minWorkerNodeKey = workerNodeKey
        minScore = score
      }
    }
    return minWorkerNodeKey
  }
}
