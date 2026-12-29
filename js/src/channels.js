import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'

// 没有监听器的频道只保留弱引用。清理回调可能晚于同名频道注册，不能删除新的映射。
const channels = new Map()
const active = new Set()
const collected = new FinalizationRegistry(({ name, ref }) => {
  if (channels.get(name) === ref) channels.delete(name)
})

function validate(name, fn) {
  if (typeof fn !== 'function') invalidArgumentType(name, 'of type function', fn)
}

function notifyError(error) {
  process.nextTick(() => { throw error })
}

class Channel {
  constructor(name) {
    this._subscribers = undefined
    this._stores = undefined
    this.name = name
    this._index = undefined
    const ref = new WeakRef(this)
    channels.set(name, ref)
    collected.register(this, { name, ref })
  }

  static [Symbol.hasInstance](value) {
    const prototype = Object.getPrototypeOf(value)
    return prototype === Channel.prototype || prototype === ActiveChannel.prototype
  }

  #activate() {
    if (active.has(this)) return
    this._subscribers = []
    this._stores = new Map()
    active.add(this)
    Object.setPrototypeOf(this, ActiveChannel.prototype)
  }

  #release() {
    if (this._subscribers.length || this._stores.size) return
    this._subscribers = undefined
    this._stores = undefined
    active.delete(this)
    Object.setPrototypeOf(this, Channel.prototype)
  }

  subscribe(fn) {
    validate('subscription', fn)
    this.#activate()
    this._subscribers.push(fn)
  }

  unsubscribe(fn = undefined) {
    const index = this._subscribers?.indexOf(fn) ?? -1
    if (index < 0) return false
    this._subscribers.splice(index, 1)
    this.#release()
    return true
  }

  get hasSubscribers() {
    return active.has(this)
  }

  publish(context = undefined) {
    if (!this._subscribers) return
    // 发布期间的增减订阅只能影响下一次发布，异常也不能阻止后续监听器。
    for (const fn of this._subscribers.slice()) {
      try {
        fn(context, this.name)
      } catch (error) {
        notifyError(error)
      }
    }
  }

  bindStore(store, transform) {
    this.#activate()
    this._stores.set(store, transform)
  }

  unbindStore(store = undefined) {
    if (!this._stores?.delete(store)) return false
    this.#release()
    return true
  }

  runStores(context, fn, receiver, ...args) {
    if (!this.hasSubscribers) return Reflect.apply(fn, receiver, args)
    let invoke = () => {
      this.publish(context)
      return Reflect.apply(fn, receiver, args)
    }
    for (const [store, transform] of this._stores) {
      const next = invoke
      invoke = () => {
        let value
        try {
          value = transform === undefined ? context : transform(context)
        } catch (error) {
          notifyError(error)
          return next()
        }
        return store.run(value, next)
      }
    }
    return invoke()
  }
}

class ActiveChannel extends Channel {
  unsubscribe(fn) {
    return super.unsubscribe(fn)
  }
  publish(context) {
    super.publish(context)
  }
  unbindStore(store) {
    return super.unbindStore(store)
  }
}

function channel(name) {
  const existing = channels.get(name)?.deref()
  if (existing) return existing
  if (typeof name !== 'string' && typeof name !== 'symbol') {
    invalidArgumentType('channel', 'one of type string or symbol', name)
  }
  return new Channel(name)
}

const phases = ['start', 'end', 'asyncStart', 'asyncEnd', 'error']
class TracingChannel {
  constructor(name) {
    if (typeof name !== 'string' && (typeof name !== 'object' || name === null)) {
      invalidArgumentType('nameOrChannels', 'of type string or an instance of TracingChannel or Object', name)
    }
    for (const phase of phases) {
      const value = typeof name === 'string' ? channel('tracing:' + name + ':' + phase) : name[phase]
      if (!(value instanceof Channel)) invalidArgumentType('nameOrChannels.' + phase, 'an instance of Channel', value)
      Object.defineProperty(this, phase, { value })
    }
  }

  get hasSubscribers() {
    return phases.some(phase => this[phase].hasSubscribers)
  }

  subscribe(listeners) {
    for (const phase of phases) if (listeners[phase]) this[phase].subscribe(listeners[phase])
  }

  unsubscribe(listeners) {
    let removed = true
    for (const phase of phases) if (listeners[phase] && !this[phase].unsubscribe(listeners[phase])) removed = false
    return removed
  }

  #invoke(context, fn) {
    return this.start.runStores(context, () => {
      try {
        return fn()
      } catch (error) {
        context.error = error
        this.error.publish(context)
        throw error
      } finally {
        this.end.publish(context)
      }
    })
  }

  traceSync(fn, context = Object.create(null), receiver, ...args) {
    if (!this.hasSubscribers) return Reflect.apply(fn, receiver, args)
    return this.#invoke(context, () => {
      const value = Reflect.apply(fn, receiver, args)
      context.result = value
      return value
    })
  }

  tracePromise(fn, context = Object.create(null), receiver, ...args) {
    if (!this.hasSubscribers) return Reflect.apply(fn, receiver, args)
    const resolve = result => {
      context.result = result
      this.asyncStart.publish(context)
      this.asyncEnd.publish(context)
      return result
    }
    const reject = error => {
      context.error = error
      this.error.publish(context)
      this.asyncStart.publish(context)
      this.asyncEnd.publish(context)
      return Promise.reject(error)
    }
    return this.#invoke(context, () => {
      const value = Reflect.apply(fn, receiver, args)
      const promise = value instanceof Promise ? value : Promise.resolve(value)
      return Promise.prototype.then.call(promise, resolve, reject)
    })
  }

  traceCallback(fn, position = -1, context = Object.create(null), receiver, ...args) {
    if (!this.hasSubscribers) return Reflect.apply(fn, receiver, args)
    const callback = args.at(position)
    validate('callback', callback)
    const owner = this
    args.splice(position, 1, function wrappedCallback(error, result) {
      if (error) {
        context.error = error
        owner.error.publish(context)
      } else context.result = result
      owner.asyncStart.runStores(context, () => {
        try {
          return Reflect.apply(callback, this, arguments)
        } finally {
          owner.asyncEnd.publish(context)
        }
      })
    })
    return this.#invoke(context, () => Reflect.apply(fn, receiver, args))
  }
}

constructorNames({ Channel, ActiveChannel, TracingChannel })

export const diagnostics = {
  Channel, channel,
  subscribe: (name, fn) => channel(name).subscribe(fn),
  unsubscribe: (name, fn) => channel(name).unsubscribe(fn),
  hasSubscribers: name => channels.get(name)?.deref()?.hasSubscribers ?? false,
  tracingChannel: name => new TracingChannel(name),
}
