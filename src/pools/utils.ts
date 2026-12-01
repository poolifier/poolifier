import cluster, {
  type ClusterSettings,
  Worker as ClusterWorker,
} from 'node:cluster'
import { existsSync } from 'node:fs'
import {
  SHARE_ENV,
  Worker as ThreadWorker,
  type WorkerOptions,
} from 'node:worker_threads'

import type { CircularBuffer } from '../circular-buffer.js'
import type {
  MessageValue,
  Task,
  TaskFunctionProperties,
} from '../utility-types.js'
import type { DynamicPoolState, TasksQueueOptions } from './pool.js'
import type { WorkerChoiceStrategiesContext } from './selection-strategies/worker-choice-strategies-context.js'

import {
  defaultAgingFactor,
  defaultLoadExponent,
} from '../queues/queue-types.js'
import { isPlainObject } from '../utils.js'
import {
  type MeasurementStatisticsRequirements,
  WorkerChoiceStrategies,
  type WorkerChoiceStrategy,
} from './selection-strategies/selection-strategies-types.js'
import {
  type IWorker,
  type IWorkerNode,
  type MeasurementStatistics,
  type WorkerInfo,
  type WorkerNodeOptions,
  type WorkerType,
  WorkerTypes,
  type WorkerUsage,
} from './worker.js'

/**
 * Default measurement statistics requirements.
 */
export const DEFAULT_MEASUREMENT_STATISTICS_REQUIREMENTS: Readonly<MeasurementStatisticsRequirements> =
  Object.freeze({
    aggregate: false,
    average: false,
    median: false,
  })

/**
 * Copies own enumerable properties into an object without a prototype.
 * @param sources - Objects to copy properties from.
 * @returns A new object without a prototype.
 * @internal
 */
export const withNullPrototype = <T extends object>(
  ...sources: (Partial<T> | undefined)[]
): T => {
  const target = Object.create(null) as T
  Object.assign(target, ...sources)
  return target
}

const defineEnumerableDataProperty = (
  target: object,
  key: PropertyKey,
  value: unknown
): void => {
  const descriptor = Object.create(null) as PropertyDescriptor
  descriptor.configurable = true
  descriptor.enumerable = true
  descriptor.value = value
  descriptor.writable = true
  Object.defineProperty(target, key, descriptor)
}

const cloneOwnPropertiesWithNullPrototype = (
  source: object,
  materializedKeys: readonly PropertyKey[],
  materializeEnumerableProperties = false,
  omittedKeys: readonly PropertyKey[] = []
): Record<PropertyKey, unknown> => {
  const clone = Object.create(null) as Record<PropertyKey, unknown>
  for (const key of Reflect.ownKeys(source)) {
    const descriptor = Object.getOwnPropertyDescriptor(source, key)
    if (descriptor == null) {
      continue
    }
    if (omittedKeys.includes(key)) {
      if (materializeEnumerableProperties && descriptor.enumerable === true) {
        Reflect.get(source, key)
      }
      continue
    }
    if (
      materializedKeys.includes(key) ||
      (materializeEnumerableProperties && descriptor.enumerable === true)
    ) {
      defineEnumerableDataProperty(clone, key, Reflect.get(source, key))
    } else {
      Object.setPrototypeOf(descriptor, null)
      Object.defineProperty(clone, key, descriptor)
    }
  }
  return clone
}

const threadWorkerOptionKeys: readonly PropertyKey[] = [
  'argv',
  'env',
  'eval',
  'execArgv',
  'name',
  'resourceLimits',
  'stderr',
  'stdin',
  'stdout',
  'trackUnmanagedFds',
  'transferList',
  'workerData',
]

const cloneDenseExecArgv = (
  execArgv: readonly string[],
  optionName: string
): string[] => {
  const clone = new Array<string>(execArgv.length)
  for (let index = 0; index < execArgv.length; index++) {
    if (!Object.hasOwn(execArgv, index)) {
      throw new TypeError(`Invalid ${optionName}: must not be a sparse array`)
    }
    defineEnumerableDataProperty(clone, index, execArgv[index])
  }
  return clone
}

const cloneArrayOwnSlots = <T>(values: readonly T[]): T[] => {
  const clone = new Array<T>(values.length)
  for (let index = 0; index < values.length; index++) {
    if (Object.hasOwn(values, index)) {
      defineEnumerableDataProperty(clone, index, values[index])
    }
  }
  Object.setPrototypeOf(clone, null)
  return clone
}

const materializeArray = <T>(values: readonly T[]): (T | undefined)[] => {
  const clone = new Array<T | undefined>(values.length)
  for (let index = 0; index < values.length; index++) {
    defineEnumerableDataProperty(
      clone,
      index,
      Object.hasOwn(values, index) ? values[index] : undefined
    )
  }
  return clone
}

const isOwnPlainObject = (value: unknown): value is object => {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const prototype = Object.getPrototypeOf(value) as null | object
  return prototype === null || prototype === Object.prototype
}

const normalizeStdioDescriptor = (value: unknown): unknown => {
  if (!isOwnPlainObject(value)) {
    return value
  }
  const descriptor = Object.create(null) as Record<PropertyKey, unknown>
  for (const key of ['fd', 'handle', '_handle']) {
    defineEnumerableDataProperty(descriptor, key, undefined)
  }
  for (const key of Reflect.ownKeys(value)) {
    const propertyDescriptor = Object.getOwnPropertyDescriptor(value, key)
    if (propertyDescriptor != null) {
      Object.setPrototypeOf(propertyDescriptor, null)
      Object.defineProperty(descriptor, key, propertyDescriptor)
    }
  }
  return descriptor
}

const cloneStdio = (stdio: readonly unknown[]): unknown[] => {
  const clone = new Array<unknown>(stdio.length)
  for (let index = 0; index < stdio.length; index++) {
    defineEnumerableDataProperty(
      clone,
      index,
      Object.hasOwn(stdio, index)
        ? normalizeStdioDescriptor(stdio[index])
        : undefined
    )
  }
  return clone
}

const getPropertyOwner = (value: object, key: string): null | object => {
  let owner: null | object = value
  while (owner !== null && !Object.hasOwn(owner, key)) {
    owner = Object.getPrototypeOf(owner) as null | object
  }
  return owner
}

const getStdioControlValue = (
  entry: object,
  key: string,
  owner: null | object
): unknown => {
  if (owner !== Object.prototype) {
    return owner === null ? undefined : Reflect.get(entry, key)
  }
  const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, key)
  if (descriptor == null) {
    return undefined
  }
  if (!Object.hasOwn(descriptor, 'value')) {
    throw new TypeError(
      `Invalid cluster.settings.stdio entry: inherited accessor '${key}' from Object.prototype is not allowed`
    )
  }
  return descriptor.value
}

const validateClusterStdioEntry = (entry: unknown): void => {
  if (typeof entry !== 'object' || entry === null) {
    return
  }
  const fdOwner = getPropertyOwner(entry, 'fd')
  const fdValue = getStdioControlValue(entry, 'fd', fdOwner)
  if (typeof fdValue === 'number') {
    if (fdOwner === Object.prototype) {
      throw new TypeError(
        "Invalid cluster.settings.stdio entry: inherited 'fd' from Object.prototype is not allowed"
      )
    }
    return
  }
  for (const key of ['handle', '_handle']) {
    const owner = getPropertyOwner(entry, key)
    const value = getStdioControlValue(entry, key, owner)
    if (
      owner === Object.prototype &&
      ((typeof value === 'object' && value !== null) ||
        typeof value === 'function')
    ) {
      throw new TypeError(
        `Invalid cluster.settings.stdio entry: inherited '${key}' from Object.prototype is not allowed`
      )
    }
  }
}

/**
 * Materializes missing cluster stdio slots and validates object-valued entries
 * before Node reads them.
 * @param stdio - Effective cluster stdio configuration.
 * @internal
 */
export const validateAndMaterializeClusterStdio = (stdio: unknown): void => {
  if (!Array.isArray(stdio)) {
    return
  }
  for (let index = 0; index < stdio.length; index++) {
    if (!Object.hasOwn(stdio, index)) {
      defineEnumerableDataProperty(stdio, index, undefined)
    }
  }
  for (const entry of stdio as unknown[]) {
    validateClusterStdioEntry(entry)
  }
}

const normalizeResourceLimits = (resourceLimits: object): object => {
  const normalizedResourceLimits = Object.create(null) as Record<
    string,
    unknown
  >
  for (const key of [
    'maxYoungGenerationSizeMb',
    'maxOldGenerationSizeMb',
    'codeRangeSizeMb',
    'stackSizeMb',
  ]) {
    if (Object.hasOwn(resourceLimits, key)) {
      defineEnumerableDataProperty(
        normalizedResourceLimits,
        key,
        Reflect.get(resourceLimits, key)
      )
    }
  }
  return normalizedResourceLimits
}

const getCaseInsensitiveEnvironmentKeys = (
  source: object
): Map<string, string> => {
  const entries = new Map<string, string>()
  for (const key of Object.keys(source)) {
    const logicalKey = key.toUpperCase()
    const previousKey = entries.get(logicalKey)
    if (previousKey == null || key < previousKey) {
      entries.set(logicalKey, key)
    }
  }
  return entries
}

const mergeCaseInsensitiveEnvironmentEntries = (
  processEnv: NodeJS.ProcessEnv,
  workerEnv: Record<string, unknown> | undefined
): Map<string, { key: string; value: unknown }> => {
  const effectiveEntries = new Map<string, { key: string; value: unknown }>()
  for (const source of [processEnv, workerEnv]) {
    if (source == null) {
      continue
    }
    for (const [logicalKey, sourceKey] of getCaseInsensitiveEnvironmentKeys(
      source
    )) {
      const previousEntry = effectiveEntries.get(logicalKey)
      const key =
        previousEntry != null && previousEntry.key < sourceKey
          ? previousEntry.key
          : sourceKey
      effectiveEntries.set(logicalKey, { key, value: source[sourceKey] })
    }
  }
  return effectiveEntries
}

/**
 * Builds the environment passed through Node's cluster boundary.
 * @param processEnv - The process environment.
 * @param workerEnv - Explicit worker environment entries.
 * @param caseInsensitive - Whether environment names are case-insensitive.
 * @returns A normalized environment without a prototype.
 * @internal
 */
export const buildClusterWorkerEnvironment = (
  processEnv: NodeJS.ProcessEnv,
  workerEnv: Record<string, unknown> | undefined,
  caseInsensitive = process.platform === 'win32'
): Record<string, unknown> => {
  if (!caseInsensitive) {
    const environment = withNullPrototype<Record<string, unknown>>(
      processEnv,
      workerEnv
    )
    for (const key of Object.keys(Object.prototype)) {
      if (!Object.hasOwn(environment, key)) {
        environment[key] = undefined
      }
    }
    return environment
  }

  const effectiveEntries = mergeCaseInsensitiveEnvironmentEntries(
    processEnv,
    workerEnv
  )
  const prototypeEntries = getCaseInsensitiveEnvironmentKeys(Object.prototype)

  const environment = Object.create(null) as Record<string, unknown>
  for (const [logicalKey, effectiveEntry] of effectiveEntries) {
    const prototypeKey = prototypeEntries.get(logicalKey)
    const key =
      prototypeKey != null && prototypeKey < effectiveEntry.key
        ? prototypeKey
        : effectiveEntry.key
    environment[key] = effectiveEntry.value
  }
  for (const [logicalKey, prototypeKey] of prototypeEntries) {
    if (!effectiveEntries.has(logicalKey)) {
      environment[prototypeKey] = undefined
    }
  }
  return environment
}

/**
 * Builds cluster settings safe for Node's ordinary-object reconstruction.
 * @param currentSettings - Current Node cluster settings.
 * @param settings - Explicit pool cluster settings.
 * @param exec - Pool worker executable.
 * @returns Normalized cluster settings.
 * @internal
 */
export const buildClusterSettings = (
  currentSettings: ClusterSettings | undefined,
  settings: ClusterSettings | undefined,
  exec: string
): ClusterSettings => {
  const normalizedSettings = withNullPrototype<ClusterSettings>(
    {
      cwd: undefined,
      gid: undefined,
      inspectPort: undefined,
      serialization: undefined,
      stdio: undefined,
      uid: undefined,
      windowsHide: undefined,
    },
    currentSettings,
    settings,
    { exec }
  )
  if (Array.isArray(normalizedSettings.args)) {
    normalizedSettings.args = materializeArray(
      normalizedSettings.args
    ) as string[]
  }
  if (Array.isArray(normalizedSettings.execArgv)) {
    normalizedSettings.execArgv = cloneDenseExecArgv(
      normalizedSettings.execArgv,
      'settings.execArgv'
    )
  }
  if (Array.isArray(normalizedSettings.stdio)) {
    normalizedSettings.stdio = cloneStdio(normalizedSettings.stdio)
  }
  return normalizedSettings
}

/**
 * Builds options for a worker thread launch.
 * @param workerOptions - Explicit worker options.
 * @returns Normalized worker options.
 * @internal
 */
export const buildThreadWorkerOptions = (
  workerOptions: undefined | WorkerOptions
): WorkerOptions => {
  const normalizedWorkerOptions =
    workerOptions == null
      ? withNullPrototype<WorkerOptions>()
      : (cloneOwnPropertiesWithNullPrototype(
          workerOptions,
          threadWorkerOptionKeys,
          true
        ) as WorkerOptions)
  if (!Object.hasOwn(normalizedWorkerOptions, 'env')) {
    defineEnumerableDataProperty(normalizedWorkerOptions, 'env', SHARE_ENV)
  }
  if (Array.isArray(normalizedWorkerOptions.argv)) {
    normalizedWorkerOptions.argv = cloneArrayOwnSlots(
      normalizedWorkerOptions.argv
    )
  }
  if (Array.isArray(normalizedWorkerOptions.execArgv)) {
    normalizedWorkerOptions.execArgv = cloneDenseExecArgv(
      normalizedWorkerOptions.execArgv,
      'workerOptions.execArgv'
    )
  }
  if (
    Object.hasOwn(normalizedWorkerOptions, 'resourceLimits') &&
    typeof normalizedWorkerOptions.resourceLimits === 'object' &&
    // Node accepts null as the absence of resource limits at runtime.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    normalizedWorkerOptions.resourceLimits !== null
  ) {
    normalizedWorkerOptions.resourceLimits = normalizeResourceLimits(
      normalizedWorkerOptions.resourceLimits
    )
  }
  if (Array.isArray(normalizedWorkerOptions.transferList)) {
    normalizedWorkerOptions.transferList = materializeArray(
      normalizedWorkerOptions.transferList
    ) as NonNullable<WorkerOptions['transferList']>
  }
  return normalizedWorkerOptions
}

export const getDefaultTasksQueueOptions = (
  poolMaxSize: number
): Required<Readonly<TasksQueueOptions>> => {
  return Object.freeze({
    agingFactor: defaultAgingFactor,
    concurrency: 1,
    loadExponent: defaultLoadExponent,
    size: poolMaxSize ** 2,
    tasksFinishedTimeout: 2000,
    tasksStealingOnBackPressure: true,
    tasksStealingRatio: 0.6,
    taskStealing: true,
  })
}

export const normalizeMapExecuteAbortSignals = (
  abortSignals: Iterable<unknown>,
  data: readonly unknown[]
): readonly AbortSignal[] => {
  if (typeof abortSignals[Symbol.iterator] !== 'function') {
    throw new TypeError('abortSignals argument must be an iterable')
  }
  const signals: readonly unknown[] = Array.isArray(abortSignals)
    ? abortSignals
    : [...abortSignals]
  for (const signal of signals) {
    if (!(signal instanceof AbortSignal)) {
      throw new TypeError(
        'abortSignals argument must be an iterable of AbortSignal'
      )
    }
  }
  if (data.length !== signals.length) {
    throw new Error('data and abortSignals arguments must have the same length')
  }
  return signals as readonly AbortSignal[]
}

export const checkFilePath = (filePath: string | undefined): void => {
  if (filePath == null) {
    throw new TypeError('The worker file path must be defined')
  }
  if (typeof filePath !== 'string') {
    throw new TypeError('The worker file path must be a string')
  }
  if (!existsSync(filePath)) {
    throw new Error(`Cannot find the worker file '${filePath}'`)
  }
}

const dynamicPoolMarker = Symbol('dynamicPool')
const dynamicPoolConstructors = new WeakSet<object>()

/**
 * Marks a dynamic pool constructor and its prototype.
 * @param constructor - The dynamic pool constructor.
 * @param constructor.prototype - The prototype used by reflective wrappers.
 * @internal
 */
export const markDynamicPoolConstructor = (constructor: {
  prototype: object
}): void => {
  const descriptor = Object.create(null) as PropertyDescriptor
  descriptor.value = true
  dynamicPoolConstructors.add(constructor)
  Object.defineProperty(constructor.prototype, dynamicPoolMarker, descriptor)
}

/**
 * Checks the constructor first; reflective wrappers may only inherit the prototype.
 * @param constructor - The pool constructor.
 * @param pool - The pool instance.
 * @returns Whether the pool is dynamic.
 * @internal
 */
export const isDynamicPool = (constructor: object, pool: object): boolean => {
  let candidate: null | object = constructor
  while (candidate != null) {
    if (dynamicPoolConstructors.has(candidate)) return true
    candidate = Object.getPrototypeOf(candidate) as null | object
  }
  return dynamicPoolMarker in pool
}

const dynamicPoolStates = new WeakMap<object | symbol, DynamicPoolState>()

/**
 * Initializes capacity tracking for a dynamic pool.
 * @param pool - The initialized pool instance.
 * @internal
 */
export const initDynamicPoolState = (pool: object): void => {
  const state: DynamicPoolState = {
    emptyEventEmitted: false,
    fullEventEmitted: false,
  }
  const key = Symbol('dynamicPoolState')
  const descriptor = Object.create(null) as PropertyDescriptor
  descriptor.configurable = true
  Object.defineProperty(pool, key, descriptor)
  dynamicPoolStates.set(pool, state)
  dynamicPoolStates.set(key, state)
}

/**
 * Gets capacity state for the pool or a proxy forwarding its own keys.
 * @param pool - The pool receiver.
 * @returns The state of a dynamic pool, if present.
 * @internal
 */
export const getDynamicPoolState = (
  pool: object
): DynamicPoolState | undefined => {
  const state = dynamicPoolStates.get(pool)
  if (state != null) return state
  for (const key of Object.getOwnPropertySymbols(pool)) {
    const proxyState = dynamicPoolStates.get(key)
    if (proxyState != null) return proxyState
  }
  return undefined
}

/**
 * Checks whether a dynamic pool with no minimum workers is empty.
 * @param workerCount - The current number of workers.
 * @param minimumNumberOfWorkers - The minimum number of workers.
 * @returns Whether the pool is empty.
 * @internal
 */
export const isDynamicPoolEmpty = (
  workerCount: number,
  minimumNumberOfWorkers: number
): boolean => minimumNumberOfWorkers === 0 && workerCount === 0

/**
 * Checks whether a dynamic pool has reached capacity.
 * @param workerCount - The current number of workers.
 * @param maximumNumberOfWorkers - The maximum number of workers.
 * @returns Whether the pool is full.
 * @internal
 */
export const isDynamicPoolFull = (
  workerCount: number,
  maximumNumberOfWorkers: number
): boolean => workerCount >= maximumNumberOfWorkers

export const checkDynamicPoolSize = (
  min: number,
  max: number | undefined
): void => {
  if (max == null) {
    throw new TypeError(
      'Cannot instantiate a dynamic pool without specifying the maximum pool size'
    )
  }
  if (!Number.isSafeInteger(max)) {
    throw new TypeError(
      'Cannot instantiate a dynamic pool with a non safe integer maximum pool size'
    )
  }
  if (min > max) {
    throw new RangeError(
      'Cannot instantiate a dynamic pool with a maximum pool size inferior to the minimum pool size'
    )
  }
  if (max === 0) {
    throw new RangeError(
      'Cannot instantiate a dynamic pool with a maximum pool size equal to zero'
    )
  }
  if (min === max) {
    throw new RangeError(
      'Cannot instantiate a dynamic pool with a minimum pool size equal to the maximum pool size. Use a fixed pool instead'
    )
  }
}

export const checkValidPriority = (priority: number | undefined): void => {
  if (priority != null && !Number.isSafeInteger(priority)) {
    throw new TypeError(`Invalid property 'priority': '${priority.toString()}'`)
  }
  if (
    priority != null &&
    Number.isSafeInteger(priority) &&
    (priority < -20 || priority > 19)
  ) {
    throw new RangeError("Property 'priority' must be between -20 and 19")
  }
}

export const checkValidWorkerChoiceStrategy = (
  workerChoiceStrategy: undefined | WorkerChoiceStrategy
): void => {
  if (
    workerChoiceStrategy != null &&
    !Object.values(WorkerChoiceStrategies).includes(workerChoiceStrategy)
  ) {
    throw new Error(`Invalid worker choice strategy '${workerChoiceStrategy}'`)
  }
}

export const checkValidWorkerNodeKeys = (
  workerNodeKeys: null | number[] | undefined,
  maxPoolSize?: number
): void => {
  if (workerNodeKeys == null) return
  if (!Array.isArray(workerNodeKeys)) {
    throw new TypeError('Invalid worker node keys: must be an array')
  }
  if (workerNodeKeys.length === 0) {
    throw new RangeError('Invalid worker node keys: must not be an empty array')
  }
  for (const workerNodeKey of workerNodeKeys) {
    if (!Number.isSafeInteger(workerNodeKey) || workerNodeKey < 0) {
      throw new TypeError(
        `Invalid worker node key '${workerNodeKey.toString()}': must be a non-negative safe integer`
      )
    }
  }
  if (new Set(workerNodeKeys).size !== workerNodeKeys.length) {
    throw new TypeError('Invalid worker node keys: must not contain duplicates')
  }
  if (maxPoolSize == null) return
  if (workerNodeKeys.length > maxPoolSize) {
    throw new RangeError(
      'Cannot add a task function with more worker node keys than the maximum number of workers in the pool'
    )
  }
  const invalidWorkerNodeKeys = workerNodeKeys.filter(
    workerNodeKey => workerNodeKey >= maxPoolSize
  )
  if (invalidWorkerNodeKeys.length > 0) {
    throw new RangeError(
      `Cannot add a task function with invalid worker node keys: ${invalidWorkerNodeKeys.toString()}. Valid keys are: 0..${(maxPoolSize - 1).toString()}`
    )
  }
}

const checkTasksQueueTuning = (options: TasksQueueOptions): void => {
  if (options.agingFactor != null && typeof options.agingFactor !== 'number') {
    throw new TypeError(
      'Invalid worker node tasks queue aging factor: must be a number'
    )
  }
  if (options.agingFactor != null && options.agingFactor < 0) {
    throw new RangeError(
      'Invalid worker node tasks queue aging factor: must be greater than or equal to 0'
    )
  }
  if (
    options.loadExponent != null &&
    typeof options.loadExponent !== 'number'
  ) {
    throw new TypeError(
      'Invalid worker node tasks queue load exponent: must be a number'
    )
  }
  if (options.loadExponent != null && options.loadExponent <= 0) {
    throw new RangeError(
      'Invalid worker node tasks queue load exponent: must be greater than 0'
    )
  }
  if (
    options.tasksStealingRatio != null &&
    typeof options.tasksStealingRatio !== 'number'
  ) {
    throw new TypeError(
      'Invalid worker node tasks stealing ratio: must be a number'
    )
  }
  if (
    options.tasksStealingRatio != null &&
    (options.tasksStealingRatio < 0 || options.tasksStealingRatio > 1)
  ) {
    throw new RangeError(
      'Invalid worker node tasks stealing ratio: must be between 0 and 1'
    )
  }
}

export const checkValidTasksQueueOptions = (
  tasksQueueOptions: TasksQueueOptions | undefined
): void => {
  if (tasksQueueOptions == null) return
  if (!isPlainObject(tasksQueueOptions)) {
    throw new TypeError('Invalid tasks queue options: must be a plain object')
  }
  if (
    tasksQueueOptions.concurrency != null &&
    !Number.isSafeInteger(tasksQueueOptions.concurrency)
  ) {
    throw new TypeError(
      'Invalid worker node tasks concurrency: must be an integer'
    )
  }
  if (
    tasksQueueOptions.concurrency != null &&
    tasksQueueOptions.concurrency <= 0
  ) {
    throw new RangeError(
      `Invalid worker node tasks concurrency: ${tasksQueueOptions.concurrency.toString()} is a negative integer or zero`
    )
  }
  if (
    tasksQueueOptions.size != null &&
    !Number.isSafeInteger(tasksQueueOptions.size)
  ) {
    throw new TypeError(
      'Invalid worker node tasks queue size: must be an integer'
    )
  }
  if (tasksQueueOptions.size != null && tasksQueueOptions.size <= 0) {
    throw new RangeError(
      `Invalid worker node tasks queue size: ${tasksQueueOptions.size.toString()} is a negative integer or zero`
    )
  }
  checkTasksQueueTuning(tasksQueueOptions)
}

export const checkWorkerNodeArguments = (
  type: undefined | WorkerType,
  filePath: string | undefined,
  opts: undefined | WorkerNodeOptions
): void => {
  if (type == null) {
    throw new TypeError('Cannot construct a worker node without a worker type')
  }
  if (!Object.values(WorkerTypes).includes(type)) {
    throw new TypeError(
      `Cannot construct a worker node with an invalid worker type '${type}'`
    )
  }
  checkFilePath(filePath)
  if (opts == null) {
    throw new TypeError(
      'Cannot construct a worker node without worker node options'
    )
  }
  if (!isPlainObject(opts)) {
    throw new TypeError(
      'Cannot construct a worker node with invalid worker node options: must be a plain object'
    )
  }
  if (opts.tasksQueueBackPressureSize == null) {
    throw new TypeError(
      'Cannot construct a worker node without a tasks queue back pressure size option'
    )
  }
  if (!Number.isSafeInteger(opts.tasksQueueBackPressureSize)) {
    throw new TypeError(
      'Cannot construct a worker node with a tasks queue back pressure size option that is not an integer'
    )
  }
  if (opts.tasksQueueBackPressureSize <= 0) {
    throw new RangeError(
      'Cannot construct a worker node with a tasks queue back pressure size option that is not a positive integer'
    )
  }
  if (opts.tasksQueueBucketSize == null) {
    throw new TypeError(
      'Cannot construct a worker node without a tasks queue bucket size option'
    )
  }
  if (!Number.isSafeInteger(opts.tasksQueueBucketSize)) {
    throw new TypeError(
      'Cannot construct a worker node with a tasks queue bucket size option that is not an integer'
    )
  }
  if (opts.tasksQueueBucketSize <= 0) {
    throw new RangeError(
      'Cannot construct a worker node with a tasks queue bucket size option that is not a positive integer'
    )
  }
  if (opts.tasksQueuePriority == null) {
    throw new TypeError(
      'Cannot construct a worker node without a tasks queue priority option'
    )
  }
  if (typeof opts.tasksQueuePriority !== 'boolean') {
    throw new TypeError(
      'Cannot construct a worker node with a tasks queue priority option that is not a boolean'
    )
  }
}

/**
 * Reusable snapshot buffer for measurement history statistics.
 * The main thread computes statistics sequentially, one history at a time.
 */
let measurementSnapshot = new Float32Array(0)

/**
 * Snapshots the given measurement history, in logical order, into the shared
 * snapshot buffer.
 * @param history - Measurement history to snapshot.
 * @returns The number of snapshot values.
 */
const snapshotMeasurementHistory = (history: CircularBuffer): number => {
  const size = history.size
  if (measurementSnapshot.length < size) {
    measurementSnapshot = new Float32Array(size)
  }
  history.copyTo(measurementSnapshot)
  return size
}

/**
 * Computes the average of the given measurement history.
 * Bit-for-bit equivalent to `average(history.toArray())`: same values, same
 * summation order, no allocation.
 * @param history - Measurement history.
 * @returns The average of the history values.
 */
const averageMeasurementHistory = (history: CircularBuffer): number => {
  const size = history.size
  if (size === 0) {
    return 0
  }
  if (size === 1) {
    // Return the raw element instead of `sum()`: accumulating `0 + value`
    // would fold `- 0` into `+ 0`, while `average()` returned `dataSet[0]`
    // as is.
    snapshotMeasurementHistory(history)
    return measurementSnapshot[0]
  }
  return history.sum() / size
}

/**
 * Swaps two elements of the given array.
 * @param data - Array whose elements are swapped.
 * @param i - Index of the first element.
 * @param j - Index of the second element.
 */
const swap = (data: Float32Array, i: number, j: number): void => {
  if (i !== j) {
    const value = data[i]
    data[i] = data[j]
    data[j] = value
  }
}

/**
 * Width under which rank selection sorts its slice instead of partitioning.
 */
const SELECTION_INSERTION_CUTOFF = 12
/**
 * Maximum number of quickselect partitions, as a factor of the slice height,
 * before rank selection falls back to a native sort.
 */
const SELECTION_DEPTH_FACTOR = 2

/**
 * Sorts the inclusive range in place using insertion sort.
 * @param data - Array to sort.
 * @param left - First index in the range.
 * @param right - Last index in the range.
 */
const sortSmallRange = (
  data: Float32Array,
  left: number,
  right: number
): void => {
  for (let i = left + 1; i <= right; i++) {
    const value = data[i]
    let j = i - 1
    while (j >= left && data[j] > value) {
      data[j + 1] = data[j]
      --j
    }
    data[j + 1] = value
  }
}

/**
 * Moves the median of the first, middle and last values to the right end.
 * @param data - Array containing the pivot candidates.
 * @param left - First index in the range.
 * @param right - Last index in the range.
 * @returns The pivot value.
 */
const movePivotToEnd = (
  data: Float32Array,
  left: number,
  right: number
): number => {
  const middle = (left + right) >> 1
  if (data[middle] < data[left]) swap(data, middle, left)
  if (data[right] < data[middle]) {
    swap(data, middle, right)
    if (data[middle] < data[left]) swap(data, middle, left)
  }
  const pivot = data[middle]
  swap(data, middle, right)
  return pivot
}

/**
 * Moves values below the pivot to the start, excluding the pivot slot.
 * @param data - Array to partition.
 * @param left - First index in the range.
 * @param right - Index of the pivot, excluded from partitioning.
 * @param pivot - Pivot value.
 * @returns The first index after the values below the pivot.
 */
const partitionBelowPivot = (
  data: Float32Array,
  left: number,
  right: number,
  pivot: number
): number => {
  let lessEnd = left
  for (let i = left; i < right; i++) {
    if (data[i] < pivot) {
      swap(data, i, lessEnd)
      ++lessEnd
    }
  }
  return lessEnd
}

/**
 * Selects the value at rank `k` of `data[0, size)` in place (partial sort).
 * Quickselect with median-of-three pivot, insertion cutoff and a depth limit
 * falling back to native sort, keeping the worst case at O(size log size).
 * @param data - Data to partially sort.
 * @param size - Number of leading elements to consider.
 * @param k - Rank to select.
 * @returns The value at rank `k`.
 */
const selectAtRank = (data: Float32Array, size: number, k: number): number => {
  let left = 0
  let right = size - 1
  let depthLeft = SELECTION_DEPTH_FACTOR * Math.ceil(Math.log2(size + 1))
  for (;;) {
    const width = right - left + 1
    if (width <= SELECTION_INSERTION_CUTOFF) {
      sortSmallRange(data, left, right)
      return data[k]
    }
    if (--depthLeft < 0) {
      data.subarray(left, right + 1).sort()
      return data[k]
    }
    const pivot = movePivotToEnd(data, left, right)
    const lessEnd = partitionBelowPivot(data, left, right, pivot)
    let equalEnd = lessEnd
    for (let i = lessEnd; i < right; i++) {
      if (data[i] === pivot) {
        swap(data, i, equalEnd)
        ++equalEnd
      }
    }
    swap(data, right, equalEnd)
    if (k < lessEnd) {
      right = lessEnd - 1
    } else if (k > equalEnd) {
      left = equalEnd + 1
    } else {
      return pivot
    }
  }
}

/**
 * Computes the median of the given measurement history.
 * Returns the same two middle values as `median(history.toArray())` for
 * finite inputs: the middle values are selected elements, not interpolated
 * ones. Inputs no measurement producer can emit (`- 0`, `NaN`) may pick a
 * different occurrence among equal-comparing values than the comparator
 * based sort did.
 * @param history - Measurement history.
 * @returns The median of the history values.
 */
const medianMeasurementHistory = (history: CircularBuffer): number => {
  const size = snapshotMeasurementHistory(history)
  if (size === 0) {
    return 0
  }
  if (size === 1) {
    return measurementSnapshot[0]
  }
  const upperRank = size >> 1
  const lowerRank = (size - 1) >> 1
  const upper = selectAtRank(measurementSnapshot, size, upperRank)
  // After the first selection, the leading `upperRank` elements are the
  // smallest ones, so the lower middle value is selected within that prefix.
  const lower =
    lowerRank === upperRank
      ? upper
      : selectAtRank(measurementSnapshot, upperRank, lowerRank)
  return (lower + upper) / 2
}

export const getRedistributionTaskFunctionsProperties = (
  liveTaskFunctionsProperties: TaskFunctionProperties[],
  sourceWorkerNode: Pick<IWorkerNode<IWorker>, 'info'>
): TaskFunctionProperties[] =>
  liveTaskFunctionsProperties.length > 0
    ? liveTaskFunctionsProperties
    : (sourceWorkerNode.info.taskFunctionsProperties ??
      liveTaskFunctionsProperties)

/**
 * Finds the ready worker with the fewest queued tasks.
 * Ties go to the lowest live worker node key.
 * @param workerNodes - The live worker nodes.
 * @param workerNodeKeys - The previously validated task affinity keys, if any.
 * @returns The destination worker node key, or `-1` if none is eligible.
 * @internal
 */
export const selectRedistributionDestinationWorkerNodeKey = (
  workerNodes: readonly Pick<IWorkerNode<IWorker>, 'info' | 'usage'>[],
  workerNodeKeys: readonly number[] | undefined
): number => {
  const candidateCount = workerNodeKeys?.length ?? workerNodes.length
  let destinationWorkerNodeKey = -1
  let minimumQueuedTasks = Number.POSITIVE_INFINITY
  for (let i = 0; i < candidateCount; i++) {
    const candidateWorkerNodeKey =
      workerNodeKeys == null ? i : workerNodeKeys[i]
    if (candidateWorkerNodeKey >= workerNodes.length) {
      continue
    }
    const candidateWorkerNode = workerNodes[candidateWorkerNodeKey]
    if (!candidateWorkerNode.info.ready) {
      continue
    }
    const queuedTasks = candidateWorkerNode.usage.tasks.queued
    if (
      queuedTasks < minimumQueuedTasks ||
      (queuedTasks === minimumQueuedTasks &&
        candidateWorkerNodeKey < destinationWorkerNodeKey)
    ) {
      destinationWorkerNodeKey = candidateWorkerNodeKey
      minimumQueuedTasks = queuedTasks
    }
  }
  return destinationWorkerNodeKey
}

/**
 * Selects the worker node to steal a task from: the one with the highest
 * number of queued tasks among the other non-empty ones. Ties are broken by
 * the lowest worker node key order, identical to selecting the first element
 * of a stable sort by decreasing queued tasks count.
 * @param workerNodes - The worker nodes to select from.
 * @param stealingWorkerNode - The worker node requesting the task to steal.
 * @returns The worker node to steal a task from, if any.
 * @internal
 */
const selectStealSourceWorkerNode = <Node extends { usage: WorkerUsage }>(
  workerNodes: Node[],
  stealingWorkerNode: Node
): Node | undefined => {
  let sourceWorkerNode: Node | undefined
  for (const candidateWorkerNode of workerNodes) {
    if (
      candidateWorkerNode !== stealingWorkerNode &&
      candidateWorkerNode.usage.tasks.queued > 0 &&
      (sourceWorkerNode === undefined ||
        candidateWorkerNode.usage.tasks.queued >
          sourceWorkerNode.usage.tasks.queued)
    ) {
      sourceWorkerNode = candidateWorkerNode
    }
  }
  return sourceWorkerNode
}

/**
 * Updates the given measurement statistics.
 * @param measurementStatistics - The measurement statistics to update.
 * @param measurementRequirements - The measurement statistics requirements.
 * @param measurementValue - The measurement value.
 * @internal
 */
const updateMeasurementStatistics = (
  measurementStatistics: MeasurementStatistics,
  measurementRequirements: MeasurementStatisticsRequirements | undefined,
  measurementValue: number | undefined
): void => {
  if (
    measurementRequirements != null &&
    measurementValue != null &&
    measurementRequirements.aggregate
  ) {
    measurementStatistics.aggregate =
      (measurementStatistics.aggregate ?? 0) + measurementValue
    if (!Number.isNaN(measurementValue)) {
      measurementStatistics.minimum = Math.min(
        measurementValue,
        measurementStatistics.minimum ?? Number.POSITIVE_INFINITY
      )
      measurementStatistics.maximum = Math.max(
        measurementValue,
        measurementStatistics.maximum ?? Number.NEGATIVE_INFINITY
      )
    }
    if (measurementRequirements.average || measurementRequirements.median) {
      measurementStatistics.history.put(measurementValue)
      if (measurementRequirements.average) {
        measurementStatistics.average = averageMeasurementHistory(
          measurementStatistics.history
        )
      } else if (measurementStatistics.average != null) {
        measurementStatistics.average = undefined
      }
      if (measurementRequirements.median) {
        measurementStatistics.median = medianMeasurementHistory(
          measurementStatistics.history
        )
      } else if (measurementStatistics.median != null) {
        measurementStatistics.median = undefined
      }
    }
  }
}
export { selectStealSourceWorkerNode, updateMeasurementStatistics }

export const updateWaitTimeWorkerUsage = <
  Worker extends IWorker,
  Data = unknown,
  Response = unknown
>(
  workerChoiceStrategiesContext:
    | undefined
    | WorkerChoiceStrategiesContext<Worker, Data, Response>,
  workerUsage: WorkerUsage,
  task: Task<Data>
): void => {
  const timestamp = performance.now()
  const taskWaitTime = timestamp - (task.timestamp ?? timestamp)
  updateMeasurementStatistics(
    workerUsage.waitTime,
    workerChoiceStrategiesContext?.getTaskStatisticsRequirements().waitTime,
    taskWaitTime
  )
}

export const updateTaskStatisticsWorkerUsage = <Response = unknown>(
  workerUsage: WorkerUsage,
  message: MessageValue<Response>
): void => {
  const workerTaskStatistics = workerUsage.tasks
  if (
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    workerTaskStatistics.executing != null &&
    workerTaskStatistics.executing > 0
  ) {
    --workerTaskStatistics.executing
  }
  if (message.workerError == null) {
    ++workerTaskStatistics.executed
  } else {
    ++workerTaskStatistics.failed
  }
}

export const updateRunTimeWorkerUsage = <
  Worker extends IWorker,
  Data = unknown,
  Response = unknown
>(
  workerChoiceStrategiesContext:
    | undefined
    | WorkerChoiceStrategiesContext<Worker, Data, Response>,
  workerUsage: WorkerUsage,
  message: MessageValue<Response>
): void => {
  if (message.workerError != null) {
    return
  }
  updateMeasurementStatistics(
    workerUsage.runTime,
    workerChoiceStrategiesContext?.getTaskStatisticsRequirements().runTime,
    message.taskPerformance?.runTime ?? 0
  )
}

export const updateEluWorkerUsage = <
  Worker extends IWorker,
  Data = unknown,
  Response = unknown
>(
  workerChoiceStrategiesContext:
    | undefined
    | WorkerChoiceStrategiesContext<Worker, Data, Response>,
  workerUsage: WorkerUsage,
  message: MessageValue<Response>
): void => {
  if (message.workerError != null) {
    return
  }
  const eluTaskStatisticsRequirements =
    workerChoiceStrategiesContext?.getTaskStatisticsRequirements().elu
  updateMeasurementStatistics(
    workerUsage.elu.active,
    eluTaskStatisticsRequirements,
    message.taskPerformance?.elu?.active ?? 0
  )
  updateMeasurementStatistics(
    workerUsage.elu.idle,
    eluTaskStatisticsRequirements,
    message.taskPerformance?.elu?.idle ?? 0
  )
  if (eluTaskStatisticsRequirements?.aggregate === true) {
    if (message.taskPerformance?.elu != null) {
      workerUsage.elu.count = (workerUsage.elu.count ?? 0) + 1
      workerUsage.elu.utilization =
        ((workerUsage.elu.utilization ?? 0) * (workerUsage.elu.count - 1) +
          message.taskPerformance.elu.utilization) /
        workerUsage.elu.count
    }
  }
}

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
export const createWorker = <Worker extends IWorker>(
  type: WorkerType,
  filePath: string,
  opts: { env?: Record<string, unknown>; workerOptions?: WorkerOptions }
): Worker => {
  switch (type) {
    case WorkerTypes.cluster:
      validateAndMaterializeClusterStdio(cluster.settings.stdio)
      return cluster.fork(
        buildClusterWorkerEnvironment(
          process.env,
          Object.hasOwn(opts, 'env') ? opts.env : undefined
        )
      ) as unknown as Worker
    case WorkerTypes.thread:
      return new ThreadWorker(
        filePath,
        buildThreadWorkerOptions(
          Object.hasOwn(opts, 'workerOptions') ? opts.workerOptions : undefined
        )
      ) as unknown as Worker
    default:
      // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
      throw new Error(`Unknown worker type '${type}'`)
  }
}

/**
 * Returns the worker type of the given worker.
 * @param worker - The worker to get the type of.
 * @returns The worker type of the given worker.
 * @internal
 */
const getWorkerType = (worker: IWorker): undefined | WorkerType => {
  if (worker instanceof ThreadWorker) {
    return WorkerTypes.thread
  }
  if (worker instanceof ClusterWorker) {
    return WorkerTypes.cluster
  }
}

/**
 * Returns the worker id of the given worker.
 * @param worker - The worker to get the id of.
 * @returns The worker id of the given worker.
 * @internal
 */
const getWorkerId = (worker: IWorker): number | undefined => {
  if (worker instanceof ThreadWorker) {
    return worker.threadId
  }
  if (worker instanceof ClusterWorker) {
    return worker.id
  }
}

export const initWorkerInfo = (worker: IWorker): WorkerInfo => {
  return {
    backPressure: false,
    backPressureStealing: false,
    continuousStealing: false,
    dynamic: false,
    id: getWorkerId(worker),
    queuedTaskAbortion: false,
    ready: false,
    stealing: false,
    stolen: false,
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    type: getWorkerType(worker)!,
  }
}

export const waitWorkerNodeEvents = async <
  Worker extends IWorker,
  Data = unknown
>(
  workerNode: IWorkerNode<Worker, Data>,
  workerNodeEvent: string,
  numberOfEventsToWait: number,
  timeout: number,
  timeoutRejection = true
): Promise<number> => {
  return await new Promise<number>((resolve, reject) => {
    let events = 0
    if (numberOfEventsToWait === 0) {
      resolve(events)
      return
    }
    const listener = () => {
      ++events
      if (events >= numberOfEventsToWait) {
        if (timeoutHandle != null) clearTimeout(timeoutHandle)
        workerNode.off(workerNodeEvent, listener)
        resolve(events)
      }
    }
    const timeoutHandle =
      timeout >= 0
        ? setTimeout(() => {
          workerNode.off(workerNodeEvent, listener)
          timeoutRejection
            ? reject(
              new Error(
                    `Timed out after ${timeout.toString()}ms waiting for ${numberOfEventsToWait.toString()} '${workerNodeEvent}' events. Received ${events.toString()} events`
              )
            )
            : resolve(events)
        }, timeout)
        : undefined
    switch (workerNodeEvent) {
      case 'backPressure':
      case 'idle':
      case 'taskFinished':
        workerNode.on(workerNodeEvent, listener)
        break
      default:
        if (timeoutHandle != null) clearTimeout(timeoutHandle)
        reject(new Error('Invalid worker node event'))
    }
  })
}
