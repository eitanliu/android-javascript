const channels = new Map()
class Channel {
  #subscribers = []
  #stores = new Map()

  constructor(name) {
    if (typeof name !== 'string' && typeof name !== 'symbol') throw new TypeError('Invalid channel name')
    this.name = name
  }

  subscribe(fn) {
    if (typeof fn !== 'function') throw new TypeError('Expected a subscriber')
    this.#subscribers.push(fn)
  }

  unsubscribe(fn) {
    const index = this.#subscribers.indexOf(fn)
    if (index < 0) return false
    this.#subscribers.splice(index, 1)
    return true
  }

  get hasSubscribers() {
    return this.#subscribers.length > 0 || this.#stores.size > 0
  }

  publish(context) {
    for (const fn of [...this.#subscribers]) fn(context, this.name)
  }

  bindStore(store, transform) {
    if (typeof store?.run !== 'function') throw new TypeError('Expected a store with run()')
    this.#stores.set(store, transform)
  }

  unbindStore(store) {
    return this.#stores.delete(store)
  }

  runStores(context, fn, receiver, ...args) {
    let invoke = () => {
      this.publish(context)
      return fn.apply(receiver, args)
    }
    for (const [store, transform] of this.#stores) {
      const next = invoke
      invoke = () => store.run(transform ? transform(context) : context, next)
    }
    return invoke()
  }
}

function channel(name) {
  if (!channels.has(name)) channels.set(name, new Channel(name))
  return channels.get(name)
}

const phases = ['start', 'end', 'asyncStart', 'asyncEnd', 'error']
class TracingChannel {
  constructor(name) {
    for (const phase of phases) {
      const value = typeof name === 'string' ? channel('tracing:' + name + ':' + phase) : name[phase]
      if (!(value instanceof Channel)) throw new TypeError('Expected a diagnostics channel for ' + phase)
      this[phase] = value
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

  traceSync(fn, context = {}, receiver, ...args) {
    return this.#invoke(context, () => {
      context.result = fn.apply(receiver, args)
      return context.result
    })
  }

  tracePromise(fn, context = {}, receiver, ...args) {
    return this.#invoke(context, () => Promise.resolve(fn.apply(receiver, args)).then(result => {
      context.result = result
      this.asyncStart.publish(context)
      this.asyncEnd.publish(context)
      return result
    }, error => {
      context.error = error
      this.error.publish(context)
      this.asyncStart.publish(context)
      this.asyncEnd.publish(context)
      throw error
    }))
  }

  traceCallback(fn, position = -1, context = {}, receiver, ...args) {
    const index = position < 0 ? args.length + position : position
    const callback = args[index]
    if (typeof callback !== 'function') throw new TypeError('Missing callback')
    const owner = this
    args[index] = function (...values) {
      if (values[0]) {
        context.error = values[0]
        owner.error.publish(context)
      } else context.result = values[1]
      return owner.asyncStart.runStores(context, () => {
        try {
          return callback.apply(this, values)
        } finally {
          owner.asyncEnd.publish(context)
        }
      })
    }
    return this.#invoke(context, () => fn.apply(receiver, args))
  }
}

export const diagnostics = {
  Channel, channel,
  subscribe: (name, fn) => channel(name).subscribe(fn),
  unsubscribe: (name, fn) => channels.get(name)?.unsubscribe(fn) ?? false,
  hasSubscribers: name => channels.get(name)?.hasSubscribers ?? false,
  tracingChannel: name => new TracingChannel(name),
}
