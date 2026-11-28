import cluster, { type Worker } from 'node:cluster'

import type { MessageValue } from '../../utility-types.js'

import { AbstractPool } from '../abstract-pool.js'
import { type PoolOptions, type PoolType, PoolTypes } from '../pool.js'
import { buildClusterSettings, type DYNAMIC_POOL_SIZE_CHECK } from '../utils.js'
import { type WorkerType, WorkerTypes } from '../worker.js'

/**
 * Options for a poolifier cluster pool.
 */
export type ClusterPoolOptions = PoolOptions<Worker>

/**
 * A cluster pool with a fixed number of workers.
 * @template Data - Type of data sent to the worker. This can only be structured-cloneable data.
 * @template Response - Type of execution response. This can only be structured-cloneable data.
 * @author [Christopher Quadflieg](https://github.com/Shinigami92)
 * @since 2.0.0
 */
export class FixedClusterPool<
  Data = unknown,
  Response = unknown
> extends AbstractPool<Worker, Data, Response> {
  /** @inheritDoc */
  protected get backPressure (): boolean {
    return this.internalBackPressure()
  }

  /** @inheritDoc */
  protected get busy (): boolean {
    return this.internalBusy()
  }

  /** @inheritDoc */
  protected get type (): PoolType {
    return PoolTypes.fixed
  }

  /** @inheritDoc */
  protected get worker (): WorkerType {
    return WorkerTypes.cluster
  }

  /**
   * Constructs a new poolifier fixed cluster pool.
   * @param numberOfWorkers - Number of workers for this pool.
   * @param filePath - Path to an implementation of a `ClusterWorker` file, which can be relative or absolute.
   * @param opts - Options for this fixed cluster pool.
   * @param maximumNumberOfWorkers - The maximum number of workers for this pool.
   * @param sizeCheck - Internal marker for dynamic bounds validation.
   */
  public constructor (
    numberOfWorkers: number,
    filePath: string,
    opts: ClusterPoolOptions = {},
    maximumNumberOfWorkers?: number,
    sizeCheck?: typeof DYNAMIC_POOL_SIZE_CHECK
  ) {
    super(numberOfWorkers, filePath, opts, maximumNumberOfWorkers, sizeCheck)
  }

  /** @inheritDoc */
  protected checkAndEmitDynamicWorkerCreationEvents (): void {
    /* noop */
  }

  /** @inheritDoc */
  protected checkAndEmitDynamicWorkerDestructionEvents (): void {
    /* noop */
  }

  /** @inheritDoc */
  protected deregisterWorkerMessageListener<Message extends Data | Response>(
    workerNodeKey: number,
    listener: (message: MessageValue<Message>) => void
  ): void {
    this.workerNodes[workerNodeKey]?.worker.off('message', listener)
  }

  /** @inheritDoc */
  protected isMain (): boolean {
    return cluster.isPrimary
  }

  /** @inheritDoc */
  protected registerOnceWorkerMessageListener<Message extends Data | Response>(
    workerNodeKey: number,
    listener: (message: MessageValue<Message>) => void
  ): void {
    this.workerNodes[workerNodeKey]?.worker.once('message', listener)
  }

  /** @inheritDoc */
  protected registerWorkerMessageListener<Message extends Data | Response>(
    workerNodeKey: number,
    listener: (message: MessageValue<Message>) => void
  ): void {
    this.workerNodes[workerNodeKey]?.worker.on('message', listener)
  }

  /** @inheritDoc */
  protected sendStartupMessageToWorker (workerNodeKey: number): void {
    this.sendToWorker(workerNodeKey, {
      ready: false,
    })
  }

  /** @inheritDoc */
  protected sendToWorker (
    workerNodeKey: number,
    message: MessageValue<Data>
  ): void {
    this.workerNodes[workerNodeKey]?.worker.send({
      ...message,
      workerId: this.getWorkerInfo(workerNodeKey)?.id,
    } satisfies MessageValue<Data>)
  }

  /** @inheritDoc */
  protected override setupHook (): void {
    cluster.setupPrimary(
      buildClusterSettings(
        cluster.settings,
        Object.hasOwn(this.opts, 'settings') ? this.opts.settings : undefined,
        this.filePath
      )
    )
  }

  /** @inheritDoc */
  protected shallCreateDynamicWorker (): boolean {
    return false
  }
}
