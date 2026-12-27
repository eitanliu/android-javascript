import Base from '@jspm/core/nodelibs/events'
import { inspect } from 'node-inspect-extracted'
import { AsyncResource } from './async-hooks'
import {
  addAbortListener, EventTarget as SessionTarget, installTargetLimits, listenerLimit, listenerWarned, targetListeners,
} from './event-target'
import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'

const capture = Symbol('captureRejections')
const rejection = Symbol.for('nodejs.rejection')
const monitor = Symbol('events.errorMonitor')
const limits = new WeakMap()
// MessagePort 的实例上限与 events.getMaxListeners(port) 所读取的默认上限独立。
export const nodeTargetLimits = new WeakMap()
const baseListenerCount = Base.listenerCount
const streamTables = new WeakSet()

// 流的常用事件先占用属性位置。单独移除监听器会保留该位置，整组移除后恢复普通插入顺序。
export function initStreamEvents(stream, options) {
  EventEmitter.init.call(stream, options)
  if (streamTables.has(stream._events)) return
  const events = { __proto__: null, close: undefined, error: undefined }
  if (stream._writableState) Object.assign(events, { prefinish: undefined, finish: undefined, drain: undefined })
  if (stream._readableState) Object.assign(events, { data: undefined, end: undefined, readable: undefined })
  stream._events = Object.assign(events, stream._events)
  streamTables.add(events)
}

function listenerCount(emitter, name) {
  if (typeof emitter.listenerCount === 'function') return emitter.listenerCount(name)
  if (emitter instanceof EventTarget) return targetListeners(emitter, name).length
  invalidArgumentType('emitter', 'an instance of EventEmitter or EventTarget', emitter)
}

function checkLimit(value, name = 'setMaxListeners') {
  if (typeof value !== 'number') invalidArgumentType(name, 'of type number', value)
  if (!(value >= 0)) {
    throw Object.assign(new RangeError('The value of "' + name + '" is out of range. It must be >= 0. Received ' + value), {
      code: 'ERR_OUT_OF_RANGE',
    })
  }
}

function configure(emitter, options) {
  const enabled = options?.captureRejections
  if (enabled && typeof enabled !== 'boolean') invalidArgumentType('options.captureRejections', 'of type boolean', enabled)
  emitter[capture] = enabled || EventEmitter.captureRejections
  if (EventEmitter.usingDomains) {
    Object.defineProperty(emitter, 'domain', { value: process.domain ?? null, configurable: true, writable: true })
  }
}

const EventEmitter = new Proxy(Base, {
  // 内置流需要原库对缺失实例方法的回退。公开查询按 Node 的 EventEmitter 和 EventTarget 规则校验。
  get(target, key, receiver) {
    const value = Reflect.get(target, key, receiver)
    if (key === 'EventEmitter' && value === Base) return EventEmitter
    return key === 'listenerCount' && value === baseListenerCount ? listenerCount : value
  },
  getOwnPropertyDescriptor(target, key) {
    const descriptor = Reflect.getOwnPropertyDescriptor(target, key)
    if (key === 'EventEmitter' && descriptor?.value === Base) descriptor.value = EventEmitter
    if (key === 'listenerCount' && descriptor?.value === baseListenerCount) descriptor.value = listenerCount
    return descriptor
  },
  defineProperty(target, key, descriptor) {
    if ((key === 'EventEmitter' || key === 'listenerCount') && descriptor.writable === false &&
        !Object.hasOwn(descriptor, 'value')) descriptor.value = EventEmitter[key]
    return Reflect.defineProperty(target, key, descriptor)
  },
  construct(target, args, type) {
    const emitter = Reflect.construct(target, args, type)
    configure(emitter, args[0])
    return emitter
  },
  apply(target, receiver, args) {
    Reflect.apply(target, receiver, args)
    configure(receiver, args[0])
  },
  set(target, key, value, receiver) {
    if (key === 'defaultMaxListeners') checkLimit(value, key)
    return Reflect.set(target, key, value, receiver)
  },
})
Object.defineProperties(EventEmitter, {
  name: { value: 'EventEmitter' },
  length: { value: 1 },
  kMaxEventTargetListeners: { value: listenerLimit },
  kMaxEventTargetListenersWarned: { value: listenerWarned },
})
EventEmitter.prototype.constructor = EventEmitter
installTargetLimits(() => EventEmitter.defaultMaxListeners)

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
  constructor(options = undefined) {
    let name
    if (typeof options === 'string') {
      name = options
      options = undefined
    } else {
      if (new.target === EventEmitterAsyncResource) {
        const value = options?.name
        if (typeof value !== 'string') invalidArgumentType('options.name', 'of type string', value)
      }
      name = options?.name || new.target.name
    }
    super(options)
    this.#resource = new EventEmitterReferencingAsyncResource(this, name, options)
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

constructorNames({ EventEmitterAsyncResource, EventEmitterReferencingAsyncResource })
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
  usingDomains: false,
  captureRejectionSymbol: rejection,
  errorMonitor: monitor,
  getEventListeners(emitter, name) {
    if (typeof emitter.listeners === 'function') return emitter.listeners(name)
    if (emitter instanceof EventTarget) return targetListeners(emitter, name)
    invalidArgumentType('emitter', 'an instance of EventEmitter or EventTarget', emitter)
  },
  getMaxListeners(emitter) {
    if (typeof emitter?.getMaxListeners === 'function') return getMaxListeners.call(emitter)
    if (typeof emitter?.[listenerLimit] === 'number') return emitter[listenerLimit]
    if (emitter instanceof EventTarget && !(emitter instanceof SessionTarget)) {
      return limits.get(emitter) ?? (emitter instanceof AbortSignal ? 0 : EventEmitter.defaultMaxListeners)
    }
    invalidArgumentType('emitter', 'an instance of EventEmitter or EventTarget', emitter)
  },
  setMaxListeners(value = EventEmitter.defaultMaxListeners, ...targets) {
    checkLimit(value)
    if (!targets.length) EventEmitter.defaultMaxListeners = value
    for (const target of targets) {
      if (target instanceof SessionTarget) {
        target[listenerLimit] = value
        target[listenerWarned] = false
        if (nodeTargetLimits.has(target)) nodeTargetLimits.set(target, value)
      } else if (target instanceof EventTarget) limits.set(target, value)
      else if (typeof target.setMaxListeners === 'function') target.setMaxListeners(value)
      else invalidArgumentType('eventTargets', 'an instance of EventEmitter or EventTarget', target)
    }
  },
  addAbortListener,
})

function abortError(signal) {
  return Object.assign(new Error('The operation was aborted'), {
    name: 'AbortError', code: 'ABORT_ERR', cause: signal.reason,
  })
}

const { emit, getMaxListeners, removeAllListeners } = EventEmitter.prototype
const count = EventEmitter.prototype.listenerCount
const initialize = EventEmitter.init
EventEmitter.init = function (options) {
  initialize.call(this)
  if (arguments.length) configure(this, options)
}
EventEmitter.prototype.setMaxListeners = function (n) {
  checkLimit(n)
  this._maxListeners = n
  return this
}

function validateListener(listener) {
  if (typeof listener !== 'function') invalidArgumentType('listener', 'of type function', listener)
}

// newListener 可以在注册过程中改写监听表。超限警告按当前列表发一次，并在下一轮交给进程。
function register(target, type, listener, prepend) {
  validateListener(listener)
  if (!target._events) {
    target._events = Object.create(null)
    target._eventsCount = 0
  } else if (target._events.newListener !== undefined) {
    target.emit('newListener', type, listener.listener ?? listener)
  }
  const table = target._events
  let list = table[type]
  if (list === undefined) {
    table[type] = listener
    target._eventsCount++
    return target
  }
  if (typeof list === 'function') table[type] = list = [list]
  if (prepend) list.unshift(listener)
  else list.push(listener)
  const max = getMaxListeners.call(target)
  if (max > 0 && list.length > max && !list.warned) {
    list.warned = true
    const message = 'Possible EventEmitter memory leak detected. ' + list.length + ' ' + String(type) +
      ' listeners added to ' + inspect(target, { depth: -1 }) + '. MaxListeners is ' + max +
      '. Use emitter.setMaxListeners() to increase limit'
    const warning = Object.assign(new Error(message), {
      name: 'MaxListenersExceededWarning', emitter: target, count: list.length, type,
    })
    process.emitWarning(warning)
  }
  return target
}
EventEmitter.prototype.on = EventEmitter.prototype.addListener = function (type, listener) {
  return register(this, type, listener, false)
}
EventEmitter.prototype.prependListener = function (type, listener) {
  return register(this, type, listener, true)
}
for (const key of ['once', 'prependOnceListener', 'removeListener']) {
  const original = EventEmitter.prototype[key]
  EventEmitter.prototype[key] = function (type, listener) {
    validateListener(listener)
    if (key === 'removeListener' && streamTables.has(this._events)) {
      const current = this._events[type]
      if (current === listener || current?.listener === listener) {
        this._eventsCount--
        this._events[type] = undefined
        if (this._events.removeListener !== undefined) this.emit('removeListener', type, current.listener ?? listener)
        return this
      }
    }
    return original.call(this, type, listener)
  }
}
EventEmitter.prototype.off = EventEmitter.prototype.removeListener
EventEmitter.prototype.removeAllListeners = function (name) {
  if (!this._events?.removeListener) streamTables.delete(this._events)
  if (arguments.length) return removeAllListeners.call(this, name)
  if (this._events?.removeListener) {
    for (const key of Reflect.ownKeys(this._events)) {
      if (key !== 'removeListener') removeAllListeners.call(this, key)
    }
    removeAllListeners.call(this, 'removeListener')
  }
  return removeAllListeners.call(this)
}
EventEmitter.prototype.listenerCount = function (name, listener) {
  if (listener == null) return count.call(this, name)
  const handlers = this._events?.[name]
  if (handlers === undefined) return 0
  const matches = fn => fn === listener || fn.listener === listener
  if (typeof handlers === 'function') return Number(matches(handlers))
  return handlers.filter(matches).length
}
EventEmitter.prototype.emit = function (name, ...args) {
  const owner = EventEmitter.usingDomains && this !== process && this.domain
  if (owner && owner !== this && typeof owner.enter === 'function') {
    if (name === 'error' && !count.call(this, name)) {
      if (count.call(this, monitor)) emit.call(this, monitor, ...args)
      const error = args[0] || new Error('Unhandled error.')
      if (typeof error === 'object') Object.assign(error, { domainEmitter: this, domain: owner, domainThrown: false })
      owner.emit('error', error)
      return false
    }
    return owner.run(() => dispatch.call(this, name, args))
  }
  return dispatch.call(this, name, args)
}

function dispatch(name, args) {
  if (name === 'error' && count.call(this, monitor)) emit.call(this, monitor, ...args)
  if (name === 'error' && !count.call(this, name) && !(args[0] instanceof Error)) {
    let description
    try {
      description = inspect(args[0])
    } catch {
      description = String(args[0])
    }
    throw Object.assign(new Error('Unhandled error. (' + description + ')'), {
      code: 'ERR_UNHANDLED_ERROR', context: args[0],
    })
  }
  if (!this[capture]) return emit.call(this, name, ...args)
  const callbacks = this.rawListeners(name)
  if (!callbacks.length && name === 'error') throw args[0]
  for (const callback of callbacks) {
    const value = Reflect.apply(callback, this, args)
    // then 可能是有副作用的访问器，只能读取一次。转发拒绝时临时停止捕获，避免错误监听器递归。
    try {
      const then = value?.then
      if (typeof then !== 'function') continue
      Reflect.apply(then, value, [undefined, error => process.nextTick(() => {
        if (typeof this[rejection] === 'function') this[rejection](error, name, ...args)
        else {
          const previous = this[capture]
          this[capture] = false
          try {
            this.emit('error', error)
          } finally {
            this[capture] = previous
          }
        }
      })])
    } catch (error) {
      this.emit('error', error)
    }
  }
  return callbacks.length > 0
}

function eventOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) invalidArgumentType('options', 'of type object', options)
  const { signal } = options
  if (signal !== undefined && typeof signal?.aborted !== 'boolean') {
    invalidArgumentType('options.signal', 'an instance of AbortSignal', signal)
  }
  if (signal?.aborted) throw abortError(signal)
  return signal
}

// 监听在调用时建立，确保调用方首次 next 之前到达的事件也不丢失。
EventEmitter.on = (source, name, options = {}) => {
  const signal = eventOptions(options)
  const close = options.close ?? []
  const high = options.highWaterMark ?? options.highWatermark ?? Number.MAX_SAFE_INTEGER
  const low = options.lowWaterMark ?? options.lowWatermark ?? 1
  for (const [value, field] of [[high, 'highWaterMark'], [low, 'lowWaterMark']]) {
    if (typeof value !== 'number') invalidArgumentType('options.' + field, 'of type number', value)
    if (!Number.isSafeInteger(value) || value < 1) {
      const range = Number.isInteger(value) ? '>= 1 && <= ' + Number.MAX_SAFE_INTEGER : 'an integer'
      throw Object.assign(new RangeError('The value of "options.' + field + '" is out of range. It must be ' +
        range + '. Received ' + value), { code: 'ERR_OUT_OF_RANGE' })
    }
  }
  const emitter = typeof source?.on === 'function'
  if (!emitter && typeof source?.addEventListener !== 'function') invalidArgumentType('emitter', 'an instance of EventEmitter', source)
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
    paused = false
    remove(name, push)
    if (emitter && name !== 'error') remove('error', fail)
    for (const event of close) remove(event, finish)
    subscription?.[Symbol.dispose]()
    for (const task of waiting.splice(0)) task.resolve({ value: undefined, done: true })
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
      if (ended) return { value: undefined, done: true }
      return new Promise((resolve, reject) => waiting.push({ resolve, reject }))
    },
    async return() {
      finish()
      return { value: undefined, done: true }
    },
    throw(error) {
      if (!(error instanceof Error)) invalidArgumentType('EventEmitter.AsyncIterator', 'an instance of Error', error)
      fail(error)
    },
    async [Symbol.asyncDispose]() {
      await this.return()
    },
  }
}

EventEmitter.once = async (source, name, options = {}) => {
  const signal = eventOptions(options)
  const emitter = typeof source?.once === 'function'
  if (!emitter && typeof source?.addEventListener !== 'function') {
    invalidArgumentType('emitter', 'an instance of EventEmitter', source)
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

// 公开名称保持与构建前一致，避免打包器改名影响监听器诊断。
for (const key of ['setMaxListeners', 'addListener', 'prependListener', 'once', 'prependOnceListener',
  'removeListener', 'removeAllListeners', 'listenerCount', 'emit']) {
  Object.defineProperty(EventEmitter.prototype[key], 'name', { value: key })
}
for (const key of ['once', 'on', 'addAbortListener']) Object.defineProperty(EventEmitter[key], 'name', { value: key })

export default EventEmitter
