import { diagnostics } from './channels'
import { defineEventAttribute } from 'event-target-shim'
import { Event, EventTarget } from './event-target'
import { createHistogram, importHistogram } from './histogram'

const tracers = new Set()
class Tracing {
  constructor({ categories }) {
    if (!Array.isArray(categories) || !categories.length || categories.some(item => typeof item !== 'string')) {
      throw new TypeError('Expected non-empty categories')
    }
    this.categories = categories.join(',')
  }

  get enabled() {
    return tracers.has(this)
  }

  enable() {
    tracers.add(this)
  }

  disable() {
    tracers.delete(this)
  }
}

const traceEvents = {
  Tracing,
  createTracing: options => new Tracing(options),
  getEnabledCategories() {
    const active = [...tracers].flatMap(item => item.categories.split(','))
    return [...new Set(active)].join(',') || undefined
  },
}

const origin = Date.now()
let previous = 0
const nativeNow = globalThis.performance?.now?.bind(globalThis.performance)
function now() {
  previous = Math.max(previous, nativeNow ? nativeNow() : Date.now() - origin)
  return previous
}

// 将脚本交还给宿主到下一次端口消息或求值开始的时间作为空闲时间。
let idleTime = 0
let idleStart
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
  if (idleStart == null) return
  idleTime += now() - idleStart
  idleStart = undefined
}

export function endTurn() {
  idleStart ??= now()
}

function eventLoopUtilization(first, second) {
  if (milestones.loopStart < 0) return { idle: 0, active: 0, utilization: 0 }
  const current = now()
  const total = idleTime + (idleStart == null ? 0 : current - idleStart)
  const newer = second ? first : { idle: total, active: current - milestones.loopStart - total }
  const prior = second || first || { idle: 0, active: 0 }
  const idle = newer.idle - prior.idle
  const active = newer.active - prior.active
  return { idle, active, utilization: active / (idle + active) }
}

const observers = new Set()
let entries = []
const permission = Symbol()
function fail(code, message) {
  throw Object.assign(new TypeError(message), { code })
}

class PerformanceEntry {
  #name
  #type
  #start
  #duration
  constructor(token, name, type, start, duration) {
    if (token !== permission) fail('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor')
    this.#name = String(name)
    this.#type = type
    this.#start = start
    this.#duration = duration
  }
  get name() {
    return this.#name
  }
  get entryType() {
    return this.#type
  }
  get startTime() {
    return this.#start
  }
  get duration() {
    return this.#duration
  }
  toJSON() {
    const { name, entryType, startTime, duration } = this
    return 'detail' in this ? { name, entryType, startTime, duration, detail: this.detail } : { name, entryType, startTime, duration }
  }
}

class PerformanceMark extends PerformanceEntry {
  #detail
  constructor(name, options = {}) {
    if (!arguments.length) fail('ERR_MISSING_ARGS', 'Missing mark name')
    if (Object.hasOwn(milestones, name)) fail('ERR_INVALID_ARG_VALUE', 'Reserved mark name')
    const start = options.startTime ?? now()
    if (typeof start !== 'number' || start < 0 || !Number.isFinite(start)) {
      fail('ERR_PERFORMANCE_INVALID_TIMESTAMP', 'Invalid start time')
    }
    super(permission, name, 'mark', start, 0)
    this.#detail = structuredClone(options.detail ?? null)
  }
  get detail() {
    return this.#detail
  }
}

class PerformanceMeasure extends PerformanceEntry {
  #detail
  constructor(token, name, start, end, detail) {
    super(token, name, 'measure', start, end - start)
    this.#detail = structuredClone(detail ?? null)
  }
  get detail() {
    return this.#detail
  }
}

class PerformanceNodeTiming extends PerformanceEntry {
  constructor() {
    super(permission, 'node', 'node', 0, 0)
  }
  get duration() {
    return now()
  }
  get idleTime() {
    return eventLoopUtilization().idle
  }
  toJSON() {
    return { ...super.toJSON(), ...milestones, idleTime: this.idleTime }
  }
}

const nodeTiming = new PerformanceNodeTiming()
for (const key of Object.keys(milestones)) {
  Object.defineProperty(nodeTiming, key, { enumerable: true, get: () => milestones[key] })
}
for (const [Type, keys] of [
  [PerformanceEntry, ['name', 'entryType', 'startTime', 'duration']],
  [PerformanceMark, ['detail']], [PerformanceMeasure, ['detail']],
]) {
  for (const key of keys) Object.defineProperty(Type.prototype, key, { enumerable: true })
}

class PerformanceObserverEntryList extends EventTarget {
  constructor(get) {
    super()
    this.get = get
  }

  getEntries() {
    return this.get().slice().sort((a, b) => a.startTime - b.startTime)
  }

  getEntriesByName(name, type) {
    return this.getEntries().filter(item => item.name === name && (!type || item.entryType === type))
  }

  getEntriesByType(type) {
    return this.getEntries().filter(item => item.entryType === type)
  }
}

const supportedTypes = Object.freeze(['mark', 'measure', 'function', 'resource'])
class PerformanceObserver {
  static get supportedEntryTypes() {
    return supportedTypes
  }

  constructor(callback) {
    this.callback = callback
    this.records = []
  }

  observe({ entryTypes, type, buffered }) {
    this.types = new Set(entryTypes ?? [type])
    observers.add(this)
    if (buffered) entries.forEach(item => this.add(item))
  }

  add(item) {
    if (!this.types.has(item.entryType)) return
    this.records.push(item)
    if (this.records.length === 1) {
      queueMicrotask(() => {
        const batch = this.takeRecords()
        if (batch.length) this.callback(new PerformanceObserverEntryList(() => batch), this)
      })
    }
  }

  takeRecords() {
    return this.records.splice(0)
  }

  disconnect() {
    observers.delete(this)
    this.records = []
  }
}

function publish(entry) {
  if (entry.entryType !== 'function') entries.push(entry)
  for (const observer of observers) observer.add(entry)
  return entry
}

function timestamp(value) {
  if (typeof value === 'number') return value
  if (Object.hasOwn(milestones, value)) return milestones[value]
  const mark = entries.findLast(item => item.entryType === 'mark' && item.name === value)
  if (!mark) throw Object.assign(new SyntaxError('Unknown mark: ' + value), { code: 12 })
  return mark.startTime
}

function clear(type, name) {
  entries = entries.filter(item => item.entryType !== type || (name !== undefined && item.name !== name))
}

function createSlidingWindowHistogram({ chunks, recordsPerChunk, chunkDuration }) {
  const byTime = chunkDuration !== undefined
  if ((recordsPerChunk !== undefined) === byTime ||
      ![chunks, recordsPerChunk ?? chunkDuration].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new RangeError('Invalid histogram window')
  }
  const buckets = new Map()
  let index = 0
  const start = now()
  function rotate() {
    const id = byTime ? Math.floor((now() - start) / chunkDuration) : Math.floor(Math.max(index - 1, 0) / recordsPerChunk)
    for (const key of buckets.keys()) if (key <= id - chunks) buckets.delete(key)
    return id
  }
  return {
    record(n) {
      if (!Number.isSafeInteger(Number(n)) || n <= 0) throw new RangeError('Invalid record')
      index++
      const id = rotate()
      if (!buckets.has(id)) buckets.set(id, [])
      buckets.get(id).push(n)
    },
    snapshot() {
      rotate()
      const histogram = createHistogram()
      for (const bucket of buckets.values()) for (const n of bucket) histogram.record(n)
      return histogram
    },
    reset() {
      buckets.clear()
      index = 0
    },
  }
}

function monitorEventLoopDelay({ resolution = 10 } = {}) {
  if (!Number.isInteger(resolution) || resolution <= 0) throw new RangeError('Invalid resolution')
  const histogram = createHistogram()
  let id
  histogram.enable = () => {
    if (id !== undefined) return false
    let last = now()
    id = setInterval(() => {
      const current = now()
      histogram.record(Math.max(1, Math.round((current - last) * 1e6)))
      last = current
    }, resolution)
    return true
  }
  histogram.disable = () => {
    if (id === undefined) return false
    clearInterval(id)
    id = undefined
    return true
  }
  return histogram
}

function timerify(fn, { histogram } = {}) {
  return function (...args) {
    const start = now()
    const finish = () => {
      const duration = now() - start
      histogram?.record(Math.max(1, Math.round(duration * 1e6)))
      const entry = new PerformanceEntry(permission, fn.name, 'function', start, duration)
      Object.defineProperty(entry, 'detail', { value: args })
      publish(entry)
    }
    let result
    try {
      result = fn.apply(this, args)
    } catch (error) {
      finish()
      throw error
    }
    if (typeof result?.then === 'function') return Promise.resolve(result).finally(finish)
    finish()
    return result
  }
}

class PerformanceResourceTiming extends PerformanceEntry {
  constructor(token, info, url, initiatorType, cacheMode, body, status, deliveryType) {
    if (token !== permission) fail('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor')
    super(token, url, 'resource', info.startTime, info.endTime - info.startTime)
    const connection = info.finalConnectionTimingInfo
    const encoded = info.encodedBodySize ?? body?.encodedBodySize ?? 0
    resourceDetails.set(this, {
      initiatorType,
      nextHopProtocol: connection?.ALPNNegotiatedProtocol,
      workerStart: info.finalServiceWorkerStartTime,
      redirectStart: info.redirectStartTime,
      redirectEnd: info.redirectEndTime,
      fetchStart: info.postRedirectStartTime,
      domainLookupStart: connection?.domainLookupStartTime,
      domainLookupEnd: connection?.domainLookupEndTime,
      connectStart: connection?.connectionStartTime,
      connectEnd: connection?.connectionEndTime,
      secureConnectionStart: connection?.secureConnectionStartTime,
      requestStart: info.finalNetworkRequestStartTime,
      finalResponseHeadersStart: info.finalNetworkResponseStartTime,
      firstInterimResponseStart: info.firstInterimNetworkResponseStartTime ?? 0,
      responseStart: info.finalNetworkResponseStartTime,
      responseEnd: info.endTime,
      encodedBodySize: encoded,
      decodedBodySize: info.decodedBodySize ?? body?.decodedBodySize ?? 0,
      transferSize: cacheMode === 'local' ? 0 : encoded + 300,
      responseStatus: status,
      deliveryType: deliveryType ?? '',
      renderBlockingStatus: 'non-blocking',
      contentType: body?.contentType ?? '',
      contentEncoding: body?.contentEncoding ?? '',
    })
  }

  toJSON() {
    const { name, entryType, startTime, duration } = this
    return { name, entryType, startTime, duration, ...resourceDetails.get(this) }
  }
}

const resourceDetails = new WeakMap()
for (const field of [
  'initiatorType', 'nextHopProtocol', 'workerStart', 'redirectStart', 'redirectEnd', 'fetchStart',
  'domainLookupStart', 'domainLookupEnd', 'connectStart', 'connectEnd', 'secureConnectionStart',
  'requestStart', 'finalResponseHeadersStart', 'firstInterimResponseStart', 'responseStart', 'responseEnd',
  'encodedBodySize', 'decodedBodySize', 'transferSize', 'responseStatus', 'deliveryType',
  'renderBlockingStatus', 'contentType', 'contentEncoding',
]) {
  Object.defineProperty(PerformanceResourceTiming.prototype, field, {
    enumerable: true,
    get() {
      return resourceDetails.get(this)[field]
    },
  })
}

class Performance extends PerformanceObserverEntryList {
  #limit = 250
  get timeOrigin() {
    return origin
  }
  now() {
    return now()
  }
  timerify(fn, options) {
    return timerify(fn, options)
  }
  mark(name, options) {
    if (!arguments.length) fail('ERR_MISSING_ARGS', 'Missing mark name')
    return publish(new PerformanceMark(name, options))
  }
  measure(name, start = 0, end = now()) {
    let detail
    if (start && typeof start === 'object') {
      const options = start
      if (options.start != null && options.end != null && options.duration != null ||
          (arguments.length > 2 && arguments[2] !== undefined && Object.keys(options).length)) {
        fail('ERR_PERFORMANCE_MEASURE_INVALID_OPTIONS', 'Invalid measure options')
      }
      detail = options.detail
      end = timestamp(options.end ?? end)
      start = timestamp(options.start ?? (options.duration == null || options.end == null ? 0 : end - options.duration))
      if (options.duration != null && options.start != null) end = start + options.duration
    }
    return publish(new PerformanceMeasure(permission, name, timestamp(start), timestamp(end), detail))
  }
  clearMarks(name) {
    clear('mark', name)
  }
  clearMeasures(name) {
    clear('measure', name)
  }
  clearResourceTimings(name) {
    clear('resource', name)
  }
  setResourceTimingBufferSize(size) {
    if (!Number.isInteger(size) || size < 0) throw new RangeError('Invalid resource buffer size')
    this.#limit = size
  }
  markResourceTiming(info, url, type, global, mode, body, status, delivery) {
    const entry = new PerformanceResourceTiming(permission, info, url, type, mode, body, status, delivery)
    if (this.getEntriesByType('resource').length < this.#limit) publish(entry)
    else queueMicrotask(() => {
      const event = new Event('resourcetimingbufferfull')
      this.dispatchEvent(event)
    })
    return entry
  }
  toJSON() {
    return { nodeTiming, timeOrigin: origin, eventLoopUtilization: eventLoopUtilization() }
  }
}

defineEventAttribute(Performance.prototype, 'resourcetimingbufferfull')
Object.defineProperty(Performance.prototype, 'nodeTiming', {
  value: nodeTiming, configurable: true, writable: true,
})
export const performance = new Performance(() => entries)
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
    PerformanceEntry, PerformanceMeasure, constants: { NODE_PERFORMANCE_GC_MAJOR: 4, NODE_PERFORMANCE_GC_MINOR: 1 },
  },
}
