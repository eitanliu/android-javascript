import { diagnostics } from './channels'
import { defineEventAttribute } from 'event-target-shim'
import { Event, EventTarget } from './event-target'
import { createHistogram, delayHistogram, importHistogram } from './histogram'
import { inspect } from 'node-inspect-extracted'
import { deprecate } from './util'
import { failure, invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'

const tracers = new Map()
class Tracing {
  #categories
  #registered

  constructor(options) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      invalidArgumentType('options', 'of type object', options)
    }
    const { categories } = options
    if (!Array.isArray(categories)) invalidArgumentType('options.categories', 'an instance of Array', categories)
    if (!categories.length) {
      throw failure(TypeError, 'ERR_TRACE_EVENTS_CATEGORY_REQUIRED', 'At least one category is required')
    }
    for (const [index, category] of categories.entries()) {
      if (typeof category !== 'string') invalidArgumentType('options.categories[' + index + ']', 'of type string', category)
    }
    this.#categories = categories
    // 注册使用创建时的类别，公开的 categories 属性则按读取时的原数组生成。
    this.#registered = categories.slice()
  }

  get categories() {
    return this.#categories.join(',')
  }

  get enabled() {
    return tracers.has(this)
  }

  enable() {
    tracers.set(this, this.#registered)
  }

  disable() {
    tracers.delete(this)
  }

  [inspect.custom](depth) {
    if (typeof depth === 'number' && depth < 0) return this
    return 'Tracing ' + inspect({ enabled: this.enabled, categories: this.categories })
  }
}

constructorNames({ Tracing })
const traceEvents = {
  createTracing: options => new Tracing(options),
  getEnabledCategories() {
    const active = [...tracers.values()].flat()
    return [...new Set(active)].join(',') || undefined
  },
}

const wallTime = Date.now
const origin = wallTime()
let previous = 0
const nativeNow = globalThis.performance?.now?.bind(globalThis.performance)
function now() {
  previous = Math.max(previous, nativeNow ? nativeNow() : wallTime() - origin)
  return previous
}

// 将脚本交还给宿主到下一次端口消息或求值开始的时间作为空闲时间。
let idleTime = 0
let idleStart
const turnObservers = new Set()
const milestones = { nodeStart: -1, v8Start: -1, environment: -1, bootstrapComplete: -1, loopStart: -1, loopExit: -1 }
export function milestone(name) {
  if (milestones[name] >= 0) return
  milestones[name] = now()
  if (name === 'loopStart') {
    idleTime = 0
    idleStart = undefined
  }
}
export function beginTurn() {
  // 按轮次采样时使用真实的脚本求值和宿主回包边界，不额外启动定时器驱动统计。
  for (const sample of turnObservers) sample()
  if (idleStart == null) return
  idleTime += now() - idleStart
  idleStart = undefined
}

export function endTurn() {
  idleStart ??= now()
}

// 仅从当前实例的求值与端口回包边界取样。跨实例传输累计时间，利用率由调用方按所选区间计算。
export function loopSnapshot() {
  if (milestones.loopStart < 0) return
  const current = now()
  const total = idleTime + (idleStart == null ? 0 : current - idleStart)
  return { __proto__: null, idle: total, active: current - milestones.loopStart - total }
}

export function utilizationFrom(snapshot, first, second) {
  if (!snapshot) return { idle: 0, active: 0, utilization: 0 }
  const newer = second ? first : snapshot
  const prior = second || first || { idle: 0, active: 0 }
  const idle = newer.idle - prior.idle
  const active = newer.active - prior.active
  return { idle, active, utilization: active / (idle + active) }
}

function eventLoopUtilization(first, second) {
  return utilizationFrom(loopSnapshot(), first, second)
}

const observers = new Map()
let entries = []
const marks = new Map()
const permission = Symbol()
function fail(code, message) {
  throw Object.assign(new TypeError(message), { code })
}

function checkOptions(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    invalidArgumentType('options', 'of type object', options)
  }
}

function missing(name) {
  fail('ERR_MISSING_ARGS', 'The "' + name + '" argument must be specified')
}

function invalidReceiver(name) {
  fail('ERR_INVALID_THIS', 'Value of "this" must be of type ' + name)
}

function inspectPerformance(receiver, value, depth, options) {
  if (depth < 0) return receiver
  const child = { ...options, depth: options.depth == null ? null : options.depth - 1 }
  return receiver.constructor.name + ' ' + inspect(value, child)
}

function markName(value) {
  const name = ''.concat(value)
  if (Object.hasOwn(milestones, name)) fail('ERR_INVALID_ARG_VALUE', "The argument 'name' is invalid. Received " + inspect(name))
  return name
}

class PerformanceEntry {
  #name
  #type
  #start
  #duration
  constructor(token = undefined, name, type, start, duration) {
    if (token !== permission) fail('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor')
    this.#name = String(name)
    this.#type = type
    this.#start = start
    this.#duration = duration
  }
  get name() {
    if (!(#name in this)) invalidReceiver('PerformanceEntry')
    return this.#name
  }
  get entryType() {
    if (!(#type in this)) invalidReceiver('PerformanceEntry')
    return this.#type
  }
  get startTime() {
    if (!(#start in this)) invalidReceiver('PerformanceEntry')
    return this.#start
  }
  get duration() {
    if (!(#duration in this)) invalidReceiver('PerformanceEntry')
    return this.#duration
  }
  toJSON() {
    if (!(#name in this)) invalidReceiver('PerformanceEntry')
    const { name, entryType, startTime, duration } = this
    return { name, entryType, startTime, duration }
  }
  [inspect.custom](depth, options) {
    return inspectPerformance(this, this.toJSON(), depth, options)
  }
}

// 标记和测量共用 detail 的内部存储。toJSON 按公开字段取值，但不读取同名用户属性。
const timingDetails = new WeakMap()
function timingJSON(entry) {
  const { name, entryType, startTime, duration } = entry
  return { name, entryType, startTime, duration, detail: timingDetails.get(entry) }
}

class PerformanceMark extends PerformanceEntry {
  constructor(name, options = {}) {
    if (!arguments.length) missing('name')
    name = markName(name)
    if (options != null) checkOptions(options)
    const start = options?.startTime ?? now()
    if (typeof start !== 'number') invalidArgumentType('startTime', 'of type number', start)
    if (start < 0) fail('ERR_PERFORMANCE_INVALID_TIMESTAMP', start + ' is not a valid timestamp')
    super(permission, name, 'mark', start, 0)
    marks.set(name, start)
    timingDetails.set(this, structuredClone(options?.detail ?? null))
  }
  get detail() {
    if (!timingDetails.has(this)) invalidReceiver('PerformanceMark')
    return timingDetails.get(this)
  }
  toJSON() {
    return timingJSON(this)
  }
}

class PerformanceMeasure extends PerformanceEntry {
  constructor(token = undefined, name, start, end, detail) {
    if (token !== permission) fail('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor')
    super(token, name, 'measure', start, end - start)
    timingDetails.set(this, structuredClone(detail ?? null))
  }
  get detail() {
    if (!timingDetails.has(this)) invalidReceiver('PerformanceMeasure')
    return timingDetails.get(this)
  }
  toJSON() {
    return timingJSON(this)
  }
}

class PerformanceNodeTiming extends PerformanceEntry {
  constructor() {
    super(permission, 'node', 'node', 0, 0)
    for (const [name, value] of Object.entries({ name: 'node', entryType: 'node', startTime: 0 })) {
      Object.defineProperty(this, name, { configurable: true, enumerable: true, value })
    }
    // 只发布本会话实际记录的里程碑和空闲时间。AndroidX 不公开 libuv 循环的事件计数。
    Object.defineProperty(this, 'duration', { configurable: true, enumerable: true, get: now })
    for (const name of ['nodeStart', 'v8Start', 'environment', 'loopStart', 'loopExit', 'bootstrapComplete']) {
      Object.defineProperty(this, name, { configurable: true, enumerable: true, get: () => milestones[name] })
    }
    Object.defineProperty(this, 'idleTime', {
      configurable: true, enumerable: true, get: () => eventLoopUtilization().idle,
    })
  }
  toJSON() {
    const { startTime, duration, nodeStart, v8Start, bootstrapComplete, environment, loopStart, loopExit, idleTime } = this
    return { name: 'node', entryType: 'node', startTime, duration, nodeStart, v8Start, bootstrapComplete, environment,
      loopStart, loopExit, idleTime }
  }
}

const nodeTiming = new PerformanceNodeTiming()
for (const [Type, keys] of [
  [PerformanceEntry, ['name', 'entryType', 'startTime', 'duration', 'toJSON']],
  [PerformanceMark, ['detail']], [PerformanceMeasure, ['detail']],
]) {
  for (const key of keys) Object.defineProperty(Type.prototype, key, { enumerable: true })
}

function byStartTime(a, b) {
  return a.startTime - b.startTime
}

class PerformanceObserverEntryList {
  #entries
  constructor(token = undefined, batch) {
    if (token !== permission) fail('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor')
    this.#entries = batch.sort(byStartTime)
  }

  getEntries() {
    if (!(#entries in this)) invalidReceiver('PerformanceObserverEntryList')
    return this.#entries.slice()
  }

  getEntriesByName(name, type = undefined) {
    if (!(#entries in this)) invalidReceiver('PerformanceObserverEntryList')
    if (!arguments.length) missing('name')
    name = ''.concat(name)
    return this.#entries.filter(item => item.name === name && (type == null || item.entryType === type))
  }

  getEntriesByType(type) {
    if (!(#entries in this)) invalidReceiver('PerformanceObserverEntryList')
    if (!arguments.length) missing('type')
    type = ''.concat(type)
    return this.#entries.filter(item => item.entryType === type)
  }

  [inspect.custom](depth, options) {
    return inspectPerformance(this, this.#entries, depth, options)
  }
}

const supportedTypes = Object.freeze(['dns', 'function', 'http', 'http2', 'mark', 'measure', 'net', 'resource'])
class PerformanceObserver {
  #types = new Set()
  #records = []
  #callback
  #multiple
  #pending
  static get supportedEntryTypes() {
    return supportedTypes
  }

  constructor(callback) {
    if (typeof callback !== 'function') invalidArgumentType('callback', 'of type function', callback)
    this.#callback = callback
  }

  observe(options = {}) {
    checkOptions(options)
    const { entryTypes, type, buffered } = { ...options }
    if (entryTypes === undefined && type === undefined) {
      fail('ERR_MISSING_ARGS', 'The "options.entryTypes" and "options.type" arguments must be specified')
    }
    if (entryTypes != null && type != null) {
      fail('ERR_INVALID_ARG_VALUE', "The property 'options.entryTypes' options.entryTypes can not set with options.type together. Received " + inspect(entryTypes))
    }
    const multiple = type === undefined
    if (this.#multiple !== undefined && multiple !== this.#multiple) {
      const target = multiple ? 'multiple observations' : 'single observation'
      throw new DOMException('PerformanceObserver can not change to ' + target, 'InvalidModificationError')
    }
    this.#multiple = multiple
    if (multiple) {
      if (!Array.isArray(entryTypes)) invalidArgumentType('options.entryTypes', 'string[]', entryTypes)
      this.#types = new Set(entryTypes.filter(item => supportedTypes.includes(item)))
    } else {
      if (!supportedTypes.includes(type)) return
      this.#types.add(type)
      if (buffered) {
        for (const item of entries) if (item.entryType === type) this.#records.push(item)
        this.#notify()
      }
    }
    if (this.#types.size) observers.set(this, { types: this.#types, add: item => this.#add(item) })
    else this.disconnect()
  }

  #add(item) {
    if (!this.#types.has(item.entryType)) return
    this.#records.push(item)
    this.#notify()
  }

  #notify() {
    if (this.#pending) return
    const emit = () => {
      if (this.#pending !== emit) return
      this.#pending = undefined
      this.#callback(new PerformanceObserverEntryList(permission, this.takeRecords()), this)
    }
    this.#pending = emit
    queueMicrotask(emit)
  }

  takeRecords() {
    return this.#records.splice(0)
  }

  disconnect() {
    observers.delete(this)
    this.#pending = undefined
    this.#records = []
    this.#multiple = undefined
    this.#types.clear()
  }

  [inspect.custom](depth, options) {
    return inspectPerformance(this, {
      connected: observers.has(this), pending: !!this.#pending, entryTypes: [...this.#types], buffer: this.#records,
    }, depth, options)
  }
}

function publish(entry, buffer = entry.entryType !== 'function') {
  if (buffer) entries.push(entry)
  for (const observer of observers.values()) observer.add(entry)
  return entry
}

function timestamp(value) {
  if (typeof value === 'number') {
    if (value < 0) fail('ERR_PERFORMANCE_INVALID_TIMESTAMP', value + ' is not a valid timestamp')
    return value
  }
  const name = ''.concat(value)
  if (Object.hasOwn(milestones, name)) return milestones[name]
  if (!marks.has(name)) throw new DOMException('The "' + name + '" performance mark has not been set', 'SyntaxError')
  return marks.get(name)
}

function clear(type, name) {
  if (name !== undefined) name = ''.concat(name)
  if (type === 'mark') {
    if (name === undefined) marks.clear()
    else marks.delete(markName(name))
  }
  entries = entries.filter(item => item.entryType !== type || (name !== undefined && item.name !== name))
}

function positiveInteger(name, value, maximum = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number') invalidArgumentType(name, 'of type number', value)
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    const range = Number.isInteger(value) ? '>= 1 && <= ' + maximum : 'an integer'
    throw failure(RangeError, 'ERR_OUT_OF_RANGE',
      'The value of "' + name + '" is out of range. It must be ' + range + '. Received ' + inspect(value))
  }
}

const windows = new WeakMap()
const windowToken = Symbol()

function windowState(value) {
  if (value == null) throw new TypeError('Missing histogram receiver')
  const state = windows.get(value)
  if (!state) invalidReceiver('SlidingWindowHistogram')
  return state
}

function rotateWindow(state) {
  const { chunkDuration, recordsPerChunk, index, start, buckets, chunks } = state
  const id = chunkDuration !== undefined
    ? Math.floor((now() - start) / chunkDuration)
    : Math.floor(Math.max(index - 1, 0) / recordsPerChunk)
  for (const key of buckets.keys()) if (key <= id - chunks) buckets.delete(key)
  return id
}

class SlidingWindowHistogram {
  constructor(token = undefined, options) {
    if (token !== windowToken) fail('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor')
    windows.set(this, { ...options, buckets: new Map(), index: 0, start: now() })
  }
  record(n) {
    const state = windowState(this)
    if (typeof n === 'bigint') {
      if (n < 1n || n > 2n ** 63n - 1n) throw failure(RangeError, 'ERR_OUT_OF_RANGE', 'value is out of range')
    } else positiveInteger('val', n)
    state.index++
    const id = rotateWindow(state)
    if (!state.buckets.has(id)) state.buckets.set(id, [])
    state.buckets.get(id).push(n)
  }
  snapshot() {
    const state = windowState(this)
    rotateWindow(state)
    const histogram = createHistogram(state.settings)
    for (const bucket of state.buckets.values()) for (const n of bucket) histogram.record(n)
    return histogram.snapshot()
  }
  reset() {
    const state = windowState(this)
    state.buckets.clear()
    state.index = 0
    state.start = now()
  }
}

constructorNames({ SlidingWindowHistogram })

function createSlidingWindowHistogram(options) {
  checkOptions(options)
  const { chunks, recordsPerChunk, chunkDuration } = options
  positiveInteger('options.chunks', chunks, 1024)
  const byTime = chunkDuration !== undefined
  if ((recordsPerChunk !== undefined) === byTime) {
    fail('ERR_INVALID_ARG_VALUE',
      'The argument \'options\' must specify exactly one of "chunkDuration" or "recordsPerChunk". Received ' + inspect(options))
  }
  // Node 以无符号 64 位纳秒存储每个时间段的长度，公开选项使用毫秒。
  if (byTime) positiveInteger('options.chunkDuration', chunkDuration, Number((2n ** 64n - 1n) / 1000000n))
  else positiveInteger('options.recordsPerChunk', recordsPerChunk)
  const { lowest, highest, figures } = options
  const settings = { lowest, highest, figures }
  // 构造时校验窗口精度与范围。各快照使用独立计数，避免重置代数干扰 diff。
  createHistogram(settings)
  return new SlidingWindowHistogram(windowToken, { chunks, recordsPerChunk, chunkDuration, settings })
}

function monitorEventLoopDelay(options = {}) {
  checkOptions(options)
  const { resolution = 10, samplePerIteration = false } = options
  if (typeof samplePerIteration !== 'boolean') {
    invalidArgumentType('options.samplePerIteration', 'of type boolean', samplePerIteration)
  }
  positiveInteger('options.resolution', resolution)
  return delayHistogram(resolution, now, samplePerIteration ? turnObservers : undefined)
}

const nodeDetails = new WeakMap()
const legacyMessage = 'Custom PerformanceEntry accessors are deprecated. Please use the detail property.'

class PerformanceNodeEntry extends PerformanceEntry {
  constructor(token = undefined, name, start, duration, detail, type = 'function') {
    super(token, name, type, start, duration)
    nodeDetails.set(this, detail)
    if (type === 'function') Object.assign(this, detail)
    // HTTP/2 的旧访问器与 detail 各自持有值，写入旧字段不修改实际测量记录。
    if (type === 'http2') {
      for (const key of Object.keys(detail)) {
        let value = detail[key]
        Object.defineProperty(this, key, {
          enumerable: true, configurable: true,
          get: deprecate(() => value, legacyMessage, 'DEP0152'),
          set: deprecate(next => { value = next }, legacyMessage, 'DEP0152'),
        })
      }
    }
  }
  get detail() {
    if (!nodeDetails.has(this)) invalidReceiver('NodePerformanceEntry')
    return nodeDetails.get(this)
  }
  toJSON() {
    if (!this || typeof this !== 'object') invalidReceiver('PerformanceEntry')
    return {
      name: super.name, entryType: super.entryType, startTime: super.startTime,
      duration: super.duration, detail: nodeDetails.get(this),
    }
  }
}

function observing(type) {
  for (const observer of observers.values()) if (observer.types.has(type)) return true
  return false
}

// 仅在同一会话已有对应观察者时才计时。完成时检查订阅，不写入可重放的全局时间线。
export function beginTiming(type, name) {
  if (!observing(type)) return
  const start = now()
  const complete = detail => {
    if (observing(type)) publish(new PerformanceNodeEntry(permission, name, start, now() - start, detail, type), false)
  }
  complete.elapsed = () => now() - start
  return complete
}

let recordablePrototype
function timerify(fn, options = {}) {
  if (typeof fn !== 'function') invalidArgumentType('fn', 'of type function', fn)
  checkOptions(options)
  const { histogram } = options
  if (histogram !== undefined) {
    recordablePrototype ??= Object.getPrototypeOf(createHistogram())
    if (!recordablePrototype.isPrototypeOf(histogram) || typeof histogram.record !== 'function') {
      invalidArgumentType('options.histogram', 'an instance of RecordableHistogram', histogram)
    }
  }
  function timed(...args) {
    const start = now()
    // 同步抛错不发布记录。构造调用保留原型和 new.target，普通调用保留原来的接收者。
    const result = new.target ? Reflect.construct(fn, args) : Reflect.apply(fn, this, args)
    const name = fn.name
    const finish = () => {
      const duration = now() - start
      histogram?.record(Math.max(1, Math.ceil(duration * 1e6)))
      publish(new PerformanceNodeEntry(permission, name, start, duration, args))
    }
    if (!new.target && typeof result?.finally === 'function') return result.finally(finish)
    finish()
    return result
  }
  return Object.defineProperties(timed, {
    length: { value: fn.length, enumerable: true, configurable: false },
    name: { value: 'timerified ' + fn.name, enumerable: true, configurable: false },
  })
}

class PerformanceResourceTiming extends PerformanceEntry {
  constructor(token = undefined, info, url, initiatorType, cacheMode, body, status, deliveryType) {
    if (token !== permission) fail('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor')
    super(token, '', 'resource')
    resourceDetails.set(this, { info, url, initiatorType, cacheMode, body, status, deliveryType })
  }

  toJSON() {
    if (!resourceDetails.has(this)) invalidReceiver('PerformanceResourceTiming')
    const output = super.toJSON()
    for (const field of Object.keys(resourceFields)) output[field] = this[field]
    return output
  }
}

// Resource Timing 按读取时的网络计时信息取值，响应流结束后更新的字段仍可见。
const resourceDetails = new WeakMap()
const resourceFields = {
  initiatorType: item => item.initiatorType,
  nextHopProtocol: ({ info }) => info.finalConnectionTimingInfo?.ALPNNegotiatedProtocol,
  workerStart: ({ info }) => info.finalServiceWorkerStartTime,
  redirectStart: ({ info }) => info.redirectStartTime,
  redirectEnd: ({ info }) => info.redirectEndTime,
  fetchStart: ({ info }) => info.postRedirectStartTime,
  domainLookupStart: ({ info }) => info.finalConnectionTimingInfo?.domainLookupStartTime,
  domainLookupEnd: ({ info }) => info.finalConnectionTimingInfo?.domainLookupEndTime,
  connectStart: ({ info }) => info.finalConnectionTimingInfo?.connectionStartTime,
  connectEnd: ({ info }) => info.finalConnectionTimingInfo?.connectionEndTime,
  secureConnectionStart: ({ info }) => info.finalConnectionTimingInfo?.secureConnectionStartTime,
  requestStart: ({ info }) => info.finalNetworkRequestStartTime,
  finalResponseHeadersStart: ({ info }) => info.finalNetworkResponseStartTime,
  firstInterimResponseStart: ({ info }) => info.firstInterimNetworkResponseStartTime ?? 0,
  responseStart: ({ info }) => info.firstInterimNetworkResponseStartTime || info.finalNetworkResponseStartTime,
  responseEnd: ({ info }) => info.endTime,
  transferSize: ({ info, cacheMode }) => cacheMode === 'local' ? 0 : info.encodedBodySize + 300,
  encodedBodySize: ({ info }) => info.encodedBodySize,
  decodedBodySize: ({ info }) => info.decodedBodySize,
  deliveryType: item => item.deliveryType,
  responseStatus: item => item.status,
  renderBlockingStatus: ({ info }) => info.renderBlocking === true ? 'blocking' : 'non-blocking',
  contentType: ({ body }) => body?.contentType ?? '',
  contentEncoding: ({ body }) => body?.contentEncoding ?? '',
}
for (const [field, read] of Object.entries({
  name: item => item.url,
  startTime: ({ info }) => info.startTime,
  duration: ({ info }) => info.endTime - info.startTime,
  ...resourceFields,
})) {
  Object.defineProperty(PerformanceResourceTiming.prototype, field, {
    enumerable: Object.hasOwn(resourceFields, field),
    configurable: true,
    get() {
      if (!resourceDetails.has(this)) invalidReceiver('PerformanceResourceTiming')
      return read(resourceDetails.get(this))
    },
  })
}

class Performance extends EventTarget {
  #limit = 250
  #pending = []
  constructor(token = undefined) {
    super()
    if (token !== permission) fail('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor')
  }
  getEntries() {
    if (this !== performance) invalidReceiver('Performance')
    return entries.slice().sort(byStartTime)
  }
  getEntriesByName(name, type = undefined) {
    if (this !== performance) invalidReceiver('Performance')
    if (!arguments.length) missing('name')
    name = ''.concat(name)
    if (type !== undefined) type = ''.concat(type)
    return entries.filter(item => item.name === name && (type === undefined || item.entryType === type)).sort(byStartTime)
  }
  getEntriesByType(type) {
    if (this !== performance) invalidReceiver('Performance')
    if (!arguments.length) missing('type')
    type = ''.concat(type)
    return entries.filter(item => item.entryType === type).sort(byStartTime)
  }
  get timeOrigin() {
    if (this !== performance) invalidReceiver('Performance')
    return origin
  }
  now() {
    if (this !== performance) invalidReceiver('Performance')
    return now()
  }
  mark(name, options = undefined) {
    if (this !== performance) invalidReceiver('Performance')
    if (!arguments.length) missing('name')
    return publish(new PerformanceMark(name, options))
  }
  measure(name, input = undefined, endMark) {
    if (this !== performance) invalidReceiver('Performance')
    if (!arguments.length) missing('name')
    if (typeof name !== 'string') invalidArgumentType('name', 'of type string', name)
    const options = input && typeof input === 'object' ? input : {}
    const { start, end, duration } = options
    if ((start !== undefined || end !== undefined) && endMark !== undefined) {
      fail('ERR_PERFORMANCE_MEASURE_INVALID_OPTIONS', 'endMark must not be specified')
    }
    if (start !== undefined && end !== undefined && duration !== undefined) {
      fail('ERR_PERFORMANCE_MEASURE_INVALID_OPTIONS', 'Must not have options.start, options.end, and options.duration specified')
    }
    let until = endMark !== undefined ? timestamp(endMark) : end !== undefined ? timestamp(end) : now()
    let from = typeof input === 'string' ? timestamp(input) : start !== undefined ? timestamp(start) : 0
    if (duration !== undefined) {
      if (start !== undefined) until = from + timestamp(duration)
      else if (end !== undefined) from = until - timestamp(duration)
    }
    return publish(new PerformanceMeasure(permission, name, from, until, options.detail))
  }
  clearMarks(name = undefined) {
    if (this !== performance) invalidReceiver('Performance')
    clear('mark', name)
  }
  clearMeasures(name = undefined) {
    if (this !== performance) invalidReceiver('Performance')
    clear('measure', name)
  }
  clearResourceTimings(name = undefined) {
    if (this !== performance) invalidReceiver('Performance')
    clear('resource', name)
  }
  setResourceTimingBufferSize(size) {
    if (this !== performance) invalidReceiver('Performance')
    if (!arguments.length) missing('maxSize')
    if (typeof size === 'bigint' || typeof size === 'symbol') {
      const type = typeof size === 'bigint' ? 'BigInt' : 'Symbol'
      fail('ERR_INVALID_ARG_TYPE', 'maxSize is a ' + type + ' and cannot be converted to a number.')
    }
    this.#limit = size >>> 0
  }
  markResourceTiming(info, url, type, global, mode, body, status, delivery = '') {
    if (mode !== '' && mode !== 'local') {
      throw Object.assign(new Error("cache must be an empty string or 'local'"), { code: 'ERR_INTERNAL_ASSERTION' })
    }
    const entry = new PerformanceResourceTiming(permission, info, url, type, mode, body, status, delivery)
    return performance.#bufferResource(entry)
  }
  #bufferResource(entry) {
    if (this.#pending.length === 0) {
      if (this.getEntriesByType('resource').length < this.#limit) return publish(entry)
      // 先通知监听器释放或扩展缓冲区，再按到达顺序补入可容纳的记录。观察器已收到记录，无需再次发布。
      setImmediate(() => {
        while (this.#pending.length) {
          this.dispatchEvent(new Event('resourcetimingbufferfull'))
          const free = this.#limit - this.getEntriesByType('resource').length
          if (free <= 0) break
          for (const next of this.#pending.splice(0, free)) entries.push(next)
        }
        this.#pending.length = 0
      })
    }
    this.#pending.push(entry)
    return publish(entry, false)
  }
  toJSON() {
    if (this !== performance) invalidReceiver('Performance')
    return { nodeTiming, timeOrigin: origin, eventLoopUtilization: eventLoopUtilization() }
  }
  [inspect.custom](depth, options) {
    return inspectPerformance(this, { nodeTiming, timeOrigin: origin }, depth, options)
  }
}

defineEventAttribute(Performance.prototype, 'resourcetimingbufferfull')
const performanceTypes = {
  Performance, PerformanceObserverEntryList, PerformanceResourceTiming, PerformanceObserver, PerformanceMark,
  PerformanceEntry, PerformanceMeasure, PerformanceNodeTiming,
}
constructorNames({ ...performanceTypes, PerformanceNodeEntry, timerify })
for (const [name, Type] of Object.entries(performanceTypes)) {
  if (Type !== PerformanceEntry) {
    Object.defineProperty(Type.prototype, Symbol.toStringTag, { value: name, configurable: true })
  }
}
Object.defineProperty(PerformanceResourceTiming.prototype, 'toJSON', { enumerable: true })
for (const Type of [PerformanceObserver, PerformanceObserverEntryList, Performance]) {
  for (const key of Object.getOwnPropertyNames(Type.prototype)) {
    if (!['constructor', 'markResourceTiming'].includes(key)) {
      Object.defineProperty(Type.prototype, key, { enumerable: true })
    }
  }
}
Object.defineProperty(Performance.prototype, 'timerify', {
  value: timerify, configurable: true, writable: true,
})
Object.defineProperty(Performance.prototype, 'nodeTiming', {
  value: nodeTiming, configurable: true, writable: true,
})
export const performance = new Performance(permission)
Object.defineProperty(Performance.prototype, 'eventLoopUtilization', {
  configurable: true, writable: true, value: eventLoopUtilization,
})

export const diagnosticModules = {
  diagnostics_channel: diagnostics,
  trace_events: traceEvents,
  perf_hooks: {
    performance, timerify, createHistogram, createSlidingWindowHistogram, importHistogram, monitorEventLoopDelay,
    eventLoopUtilization,
    Performance, PerformanceObserverEntryList, PerformanceResourceTiming, PerformanceObserver, PerformanceMark,
    PerformanceEntry, PerformanceMeasure,
  },
}

const constants = {}
for (const [name, value] of Object.entries({
  MAJOR: 4, MINOR: 1, MINOR_MARK_SWEEP: 2, INCREMENTAL: 8, WEAKCB: 16,
  FLAGS_NO: 0, FLAGS_CONSTRUCT_RETAINED: 2, FLAGS_FORCED: 4, FLAGS_SYNCHRONOUS_PHANTOM_PROCESSING: 8,
  FLAGS_ALL_AVAILABLE_GARBAGE: 16, FLAGS_ALL_EXTERNAL_MEMORY: 32, FLAGS_SCHEDULE_IDLE: 64,
})) {
  Object.defineProperty(constants, 'NODE_PERFORMANCE_GC_' + name, { value, enumerable: true })
}
Object.defineProperty(diagnosticModules.perf_hooks, 'constants', { value: constants, enumerable: true })
