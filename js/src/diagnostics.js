import { diagnostics } from './channels'
import { Event, EventTarget } from 'event-target-shim'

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

const observers = new Set()
let entries = []
class PerformanceEntry {
  constructor(name, type, start, duration, detail = null) {
    this.name = String(name)
    this.entryType = type
    this.startTime = start
    this.duration = duration
    this.detail = detail
  }

  toJSON() {
    return { ...this }
  }
}

class PerformanceMark extends PerformanceEntry {
  constructor(name, options = {}) {
    super(name, 'mark', options.startTime ?? now(), 0, options.detail)
  }
}

class PerformanceMeasure extends PerformanceEntry {
  constructor(name, start, end, detail) {
    super(name, 'measure', start, end - start, detail)
  }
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

class PerformanceObserver {
  static supportedEntryTypes = ['mark', 'measure', 'function', 'resource']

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
  const mark = entries.findLast(item => item.entryType === 'mark' && item.name === value)
  if (!mark) throw new Error('Unknown mark: ' + value)
  return mark.startTime
}

function clear(type, name) {
  entries = entries.filter(item => item.entryType !== type || (name !== undefined && item.name !== name))
}

function createHistogram() {
  let values = []
  let last = now()
  return {
    record(value) {
      if (typeof value === 'bigint') value = Number(value)
      if (!Number.isSafeInteger(value) || value < 1) throw new RangeError('Expected a positive integer')
      values.push(value)
    },
    reset() {
      values = []
      last = now()
    },
    recordDelta() {
      const current = now()
      this.record(Math.max(1, Math.round((current - last) * 1e6)))
      last = current
    },
    get count() {
      return values.length
    },
    get min() {
      return values.reduce((a, b) => Math.min(a, b), Number(2n ** 63n - 1n))
    },
    get max() {
      return values.reduce((a, b) => Math.max(a, b), 0)
    },
    get mean() {
      return values.reduce((a, b) => a + b, 0) / values.length
    },
    get stddev() {
      const mean = this.mean
      return Math.sqrt(values.reduce((sum, n) => sum + (n - mean) ** 2, 0) / values.length)
    },
    get countBigInt() {
      return BigInt(this.count)
    },
    get minBigInt() {
      return this.count ? BigInt(this.min) : 2n ** 63n - 1n
    },
    get maxBigInt() {
      return BigInt(this.max)
    },
    percentileBigInt(percent) {
      return BigInt(this.percentile(percent))
    },
    percentile(percent) {
      if (!(percent > 0 && percent <= 100)) throw new RangeError('Invalid percentile')
      return [...values].sort((a, b) => a - b)[Math.ceil(percent * values.length / 100) - 1] ?? 0
    },
  }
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
      publish(new PerformanceEntry(fn.name, 'function', start, duration, args))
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
  constructor(info, url, initiatorType, cacheMode, body, status, deliveryType) {
    super(url, 'resource', info.startTime, info.endTime - info.startTime)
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
    return publish(new PerformanceMark(name, options))
  }
  measure(name, start = 0, end = now()) {
    let detail
    if (start && typeof start === 'object') {
      const options = start
      detail = options.detail
      end = timestamp(options.end ?? end)
      start = timestamp(options.start ?? (options.duration == null ? 0 : end - options.duration))
      if (options.duration != null) end = start + options.duration
    }
    return publish(new PerformanceMeasure(name, timestamp(start), timestamp(end), detail))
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
    const entry = new PerformanceResourceTiming(info, url, type, mode, body, status, delivery)
    if (this.getEntriesByType('resource').length < this.#limit) publish(entry)
    else queueMicrotask(() => {
      const event = new Event('resourcetimingbufferfull')
      this.dispatchEvent(event)
      this.onresourcetimingbufferfull?.(event)
    })
    return entry
  }
  toJSON() {
    return { timeOrigin: origin }
  }
}

export const performance = new Performance(() => entries)

export const diagnosticModules = {
  diagnostics_channel: diagnostics,
  trace_events: traceEvents,
  perf_hooks: {
    performance, timerify, createHistogram, createSlidingWindowHistogram, monitorEventLoopDelay,
    Performance, PerformanceObserverEntryList, PerformanceResourceTiming, PerformanceObserver, PerformanceMark,
    PerformanceEntry, PerformanceMeasure, constants: { NODE_PERFORMANCE_GC_MAJOR: 4, NODE_PERFORMANCE_GC_MINOR: 1 },
  },
}
