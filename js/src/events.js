import Base from '@jspm/core/nodelibs/events'

const capture = Symbol('captureRejections')
const rejection = Symbol.for('nodejs.rejection')
const monitor = Symbol('events.errorMonitor')
const limits = new WeakMap()
const EventEmitter = new Proxy(Base, {
  construct(target, args, type) {
    const emitter = Reflect.construct(target, args, type)
    emitter[capture] = args[0]?.captureRejections ?? EventEmitter.captureRejections
    return emitter
  },
})

// 资源编号和同步嵌套作用域只属于当前 isolate，不引用宿主线程或进程标识。
let executionId = 1
let lastResource = executionId

export function nextResourceId() {
  return ++lastResource
}

class EmitterResource {
  #id = nextResourceId()
  #trigger
  #emitter
  constructor(emitter, trigger = executionId) {
    if (!Number.isSafeInteger(trigger) || trigger < -1) {
      throw Object.assign(new RangeError('Invalid triggerAsyncId'), { code: 'ERR_INVALID_ASYNC_ID' })
    }
    this.#emitter = emitter
    this.#trigger = trigger
  }
  get eventEmitter() {
    return this.#emitter
  }
  asyncId() {
    return this.#id
  }
  triggerAsyncId() {
    return this.#trigger
  }
  runInAsyncScope(fn, receiver, ...args) {
    const previous = executionId
    executionId = this.#id
    try {
      return Reflect.apply(fn, receiver, args)
    } finally {
      executionId = previous
    }
  }
  bind(fn, receiver) {
    if (typeof fn !== 'function') throw Object.assign(new TypeError('Expected a function'), { code: 'ERR_INVALID_ARG_TYPE' })
    const resource = this
    const explicit = arguments.length > 1
    function bound(...args) {
      return resource.runInAsyncScope(fn, explicit ? receiver : this, ...args)
    }
    Object.defineProperty(bound, 'length', { configurable: true, value: fn.length })
    return bound
  }
  emitDestroy() {
    return this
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
    this.#resource = new EmitterResource(this, options?.triggerAsyncId)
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
    return emitter.listeners(name)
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
  addAbortListener(signal, listener) {
    if (typeof listener !== 'function') throw new TypeError('Expected a listener')
    if (signal.aborted) queueMicrotask(listener)
    else signal.addEventListener('abort', listener, { once: true })
    return { [Symbol.dispose]() { signal.removeEventListener('abort', listener) } }
  },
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
EventEmitter.on = (source, name, { signal, close = [] } = {}) => {
  if (signal?.aborted) throw abortError(signal)
  const buffered = []
  const waiting = []
  let ended = false
  let failure
  function push(...value) {
    if (waiting.length) waiting.shift().resolve({ value, done: false })
    else buffered.push(value)
  }
  function finish() {
    if (ended) return
    ended = true
    source.off(name, push)
    if (name !== 'error') source.off('error', fail)
    for (const event of close) source.off(event, finish)
    signal?.removeEventListener('abort', abort)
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
  source.on(name, push)
  if (name !== 'error') source.on('error', fail)
  for (const event of close) source.on(event, finish)
  signal?.addEventListener('abort', abort, { once: true })
  return {
    [Symbol.asyncIterator]() {
      return this
    },
    async next() {
      if (buffered.length) return { value: buffered.shift(), done: false }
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
  }
}

const once = EventEmitter.once
EventEmitter.once = async (source, name, { signal } = {}) => {
  if (!signal) return once(source, name)
  const events = EventEmitter.on(source, name, { signal })
  try {
    return (await events.next()).value
  } finally {
    await events.return()
  }
}

export default EventEmitter
