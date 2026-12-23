import diagnostics from '@jspm/core/nodelibs/diagnostics_channel'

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

function list(get) {
  return {
    getEntries: () => get().slice().sort((a, b) => a.startTime - b.startTime),
    getEntriesByName: (name, type) => get().filter(item => item.name === name && (!type || item.entryType === type)),
    getEntriesByType: type => get().filter(item => item.entryType === type),
  }
}

class PerformanceObserver {
  static supportedEntryTypes = ['mark', 'measure', 'function']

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
        if (batch.length) this.callback(list(() => batch), this)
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
  return {
    record(value) {
      if (typeof value === 'bigint') value = Number(value)
      if (!Number.isSafeInteger(value) || value < 1) throw new RangeError('Expected a positive integer')
      values.push(value)
    },
    reset() {
      values = []
    },
    get count() {
      return values.length
    },
    get min() {
      return values.reduce((a, b) => Math.min(a, b), Infinity)
    },
    get max() {
      return values.reduce((a, b) => Math.max(a, b), 0)
    },
    get mean() {
      return values.reduce((a, b) => a + b, 0) / values.length
    },
    percentile(percent) {
      if (!(percent > 0 && percent <= 100)) throw new RangeError('Invalid percentile')
      return [...values].sort((a, b) => a - b)[Math.ceil(percent * values.length / 100) - 1] ?? 0
    },
  }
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

export const performance = {
  ...list(() => entries),
  now, timeOrigin: origin, timerify,
  mark: (name, options) => publish(new PerformanceMark(name, options)),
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
  },
  clearMarks: name => clear('mark', name),
  clearMeasures: name => clear('measure', name),
}

export const diagnosticModules = {
  diagnostics_channel: {
    ...diagnostics,
    subscribe: (name, listener) => diagnostics.channel(name).subscribe(listener),
    unsubscribe: (name, listener) => diagnostics.channel(name).unsubscribe(listener),
    hasSubscribers: name => !!diagnostics.channel(name).hasSubscribers,
  },
  trace_events: traceEvents,
  perf_hooks: {
    performance, timerify, createHistogram, PerformanceObserver, PerformanceMark,
    PerformanceEntry, PerformanceMeasure, constants: { NODE_PERFORMANCE_GC_MAJOR: 4, NODE_PERFORMANCE_GC_MINOR: 1 },
  },
}
