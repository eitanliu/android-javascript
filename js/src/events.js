import Base from '@jspm/core/nodelibs/events'
import { AsyncResource } from './async-hooks'
import { addAbortListener, targetListeners } from './event-target'

const capture = Symbol('captureRejections')
const rejection = Symbol.for('nodejs.rejection')
const monitor = Symbol('events.errorMonitor')
const limits = new WeakMap()
const EventEmitter = new Proxy(Base, {
  construct(target, args, type) {
    const emitter = Reflect.construct(target, args, type)
    emitter[capture] = args[0]?.captureRejections ?? EventEmitter.captureRejections
    if (EventEmitter.usingDomains) {
      Object.defineProperty(emitter, 'domain', { value: process.domain ?? null, configurable: true, writable: true })
    }
    return emitter
  },
})

class EventEmitterReferencingAsyncResource extends AsyncResource {
  #emitter
  constructor(emitter, type, options) {
    super(type, options)
    this.#emitter = emitter
  }
  get eventEmitter() {
    return this.#emitter
  }
}

class EventEmitterAsyncResource extends EventEmitter {
  #resource
  constructor(options) {
    if (typeof options === 'string') options = { name: options }
    if (new.target === EventEmitterAsyncResource && typeof options?.name !== 'string') {
      throw Object.assign(new TypeError('Expected a resource name'), { code: 'ERR_INVALID_ARG_TYPE' })
    }
    super(options)
    this.#resource = new EventEmitterReferencingAsyncResource(this, options?.name ?? new.target.name, options)
  }
  get asyncResource() {
    return this.#resource
  }
  get asyncId() {
    return this.#resource.asyncId()
  }
  get triggerAsyncId() {
    return this.#resource.triggerAsyncId()
  }
  emit(name, ...args) {
    return this.#resource.runInAsyncScope(super.emit, this, name, ...args)
  }
  emitDestroy() {
    this.#resource.emitDestroy()
  }
}

Object.defineProperty(EventEmitter, 'EventEmitterAsyncResource', {
  configurable: true, enumerable: true, get: () => EventEmitterAsyncResource,
})
let captureDefault = false
Object.defineProperty(EventEmitter, 'captureRejections', {
  enumerable: true,
  get: () => captureDefault,
  set(value) {
    if (typeof value !== 'boolean') {
      throw Object.assign(new TypeError('Expected a boolean'), { code: 'ERR_INVALID_ARG_TYPE' })
    }
    captureDefault = value
  },
})

Object.assign(EventEmitter, {
  EventEmitter,
  usingDomains: false,
  captureRejectionSymbol: rejection,
  errorMonitor: monitor,
  kMaxEventTargetListeners: Symbol('events.maxListeners'),
  kMaxEventTargetListenersWarned: Symbol('events.warned'),
  getEventListeners(emitter, name) {
    return typeof emitter?.listeners === 'function' ? emitter.listeners(name) : targetListeners(emitter, name)
  },
  getMaxListeners(emitter) {
    return emitter.getMaxListeners?.() ?? limits.get(emitter) ?? EventEmitter.defaultMaxListeners
  },
  setMaxListeners(value = EventEmitter.defaultMaxListeners, ...targets) {
    if (typeof value !== 'number' || !(value >= 0)) throw new RangeError('Invalid maximum listener count')
    if (!targets.length) EventEmitter.defaultMaxListeners = value
    for (const target of targets) {
      if (typeof target.setMaxListeners === 'function') target.setMaxListeners(value)
      else if (target.addEventListener) limits.set(target, value)
      else throw new TypeError('Expected an event emitter or target')
    }
  },
  addAbortListener,
})

function abortError(signal) {
  return Object.assign(new Error('The operation was aborted'), {
    name: 'AbortError', code: 'ABORT_ERR', cause: signal.reason,
  })
}

const emit = EventEmitter.prototype.emit
const count = EventEmitter.prototype.listenerCount
EventEmitter.prototype.listenerCount = function (name, listener) {
  if (!listener) return count.call(this, name)
  return this.listeners(name).filter(fn => fn === listener).length
}
EventEmitter.prototype.emit = function (name, ...args) {
  const owner = EventEmitter.usingDomains && this !== process && this.domain
  if (owner && owner !== this && typeof owner.enter === 'function') {
    if (name === 'error' && !this.listenerCount(name)) {
      if (this.listenerCount(monitor)) emit.call(this, monitor, ...args)
      const error = args[0] instanceof Error ? args[0] : new Error(String(args[0]))
      Object.assign(error, { domainEmitter: this, domain: owner, domainThrown: false })
      owner.emit('error', error)
      return false
    }
    return owner.run(() => dispatch.call(this, name, args))
  }
  return dispatch.call(this, name, args)
}

function dispatch(name, args) {
  if (name === 'error' && this.listenerCount(monitor)) emit.call(this, monitor, ...args)
  if (name === 'error' && !this.listenerCount(name) && !(args[0] instanceof Error)) {
    throw Object.assign(new Error('Unhandled error. (' + String(args[0]) + ')'), {
      code: 'ERR_UNHANDLED_ERROR', context: args[0],
    })
  }
  if (!this[capture] || name === 'error') return emit.call(this, name, ...args)
  const callbacks = this.rawListeners(name)
  for (const callback of callbacks) {
    const value = callback.apply(this, args)
    if (typeof value?.then !== 'function') continue
    Promise.resolve(value).catch(error => {
      if (this[rejection]) this[rejection](error, name, ...args)
      else this.emit('error', error)
    })
  }
  return callbacks.length > 0
}

// 监听在调用时建立，确保调用方首次 next 之前到达的事件也不丢失。
EventEmitter.on = (source, name, options = {}) => {
  const { signal, close = [] } = options
  if (signal?.aborted) throw abortError(signal)
  const high = options.highWaterMark ?? options.highWatermark ?? Number.MAX_SAFE_INTEGER
  const low = options.lowWaterMark ?? options.lowWatermark ?? 1
  for (const value of [high, low]) {
    if (typeof value !== 'number') throw Object.assign(new TypeError('Expected a number'), { code: 'ERR_INVALID_ARG_TYPE' })
    if (!Number.isSafeInteger(value) || value < 1) throw Object.assign(new RangeError('Invalid watermark'), { code: 'ERR_OUT_OF_RANGE' })
  }
  const emitter = typeof source?.on === 'function'
  const add = emitter ? source.on.bind(source) : source.addEventListener.bind(source)
  const remove = emitter ? source.removeListener.bind(source) : source.removeEventListener.bind(source)
  const buffered = []
  const waiting = []
  let ended = false
  let failure
  let paused = false
  let subscription
  function push(...value) {
    if (waiting.length) waiting.shift().resolve({ value, done: false })
    else {
      buffered.push(value)
      if (!paused && buffered.length > high) {
        paused = true
        source.pause()
      }
    }
  }
  function finish() {
    if (ended) return
    ended = true
    remove(name, push)
    if (emitter && name !== 'error') remove('error', fail)
    for (const event of close) remove(event, finish)
    subscription?.[Symbol.dispose]()
    for (const task of waiting.splice(0)) task.resolve({ done: true })
  }
  function fail(error) {
    if (waiting.length) waiting.shift().reject(error)
    else failure = error
    finish()
  }
  function abort() {
    fail(abortError(signal))
  }
  add(name, push)
  if (emitter && name !== 'error') add('error', fail)
  for (const event of close) add(event, finish)
  if (signal) subscription = addAbortListener(signal, abort)
  return {
    [Symbol.asyncIterator]() {
      return this
    },
    async next() {
      if (buffered.length) {
        const value = buffered.shift()
        if (paused && buffered.length < low) {
          paused = false
          source.resume()
        }
        return { value, done: false }
      }
      if (failure) {
        const error = failure
        failure = undefined
        throw error
      }
      if (ended) return { done: true }
      return new Promise((resolve, reject) => waiting.push({ resolve, reject }))
    },
    async return() {
      finish()
      buffered.length = 0
      return { done: true }
    },
    throw(error) {
      if (!(error instanceof Error)) throw Object.assign(new TypeError('Expected an Error'), { code: 'ERR_INVALID_ARG_TYPE' })
      fail(error)
    },
    async [Symbol.asyncDispose]() {
      await this.return()
    },
  }
}

EventEmitter.once = async (source, name, { signal } = {}) => {
  if (signal?.aborted) throw abortError(signal)
  const emitter = typeof source?.once === 'function'
  if (!emitter && typeof source?.addEventListener !== 'function') {
    throw Object.assign(new TypeError('Expected an event emitter or target'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  return new Promise((resolve, reject) => {
    let subscription
    function cleanup() {
      if (emitter) {
        source.removeListener(name, complete)
        if (name !== 'error') source.removeListener('error', fail)
      } else source.removeEventListener(name, complete)
      subscription?.[Symbol.dispose]()
    }
    function complete(...args) {
      cleanup()
      resolve(args)
    }
    function fail(error) {
      cleanup()
      reject(error)
    }
    if (signal) subscription = addAbortListener(signal, () => fail(abortError(signal)))
    if (emitter) {
      source.once(name, complete)
      if (name !== 'error') source.once('error', fail)
    } else source.addEventListener(name, complete, { once: true })
  })
}

export default EventEmitter
