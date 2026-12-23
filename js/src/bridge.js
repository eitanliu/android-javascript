import { uncaught } from './session-process'
import { beginTurn, endTurn } from './diagnostics'
import { ResourceReference } from './resources'

export function connect(port) {
  let nextId = 0
  let terminated = false
  const pending = new Map()
  port.onmessage = ({ data }) => {
    const { id, error, code, result } = JSON.parse(data)
    const task = pending.get(id)
    if (!task) return
    beginTurn()
    pending.delete(id)
    if (error !== undefined) {
      const failure = new Error(error)
      if (code) failure.code = code
      task.reject(failure)
    } else task.resolve(result)
    Promise.resolve().then(endTurn)
  }

  function request(method, args) {
    const id = ++nextId
    const promise = new Promise((resolve, reject) => {
      if (terminated) throw new Error('Session exited')
      if (pending.size >= 256) throw new Error('Too many pending operations')
      const data = JSON.stringify({ id, method, args })
      if (data.length > 4 * 1024 * 1024) throw new RangeError('Message too large')
      port.postMessage(data)
      Promise.resolve().then(endTurn)
      const tracked = method !== 'socket' || !['read', 'accept'].includes(args[0])
      pending.set(id, { resolve, reject, method, tracked })
    })
    function cancel() {
      if (pending.delete(id)) port.postMessage(JSON.stringify({ id, method: 'cancel' }))
    }
    return { promise, cancel }
  }
  request.exit = (code, signal, trace) => {
    terminated = true
    port.postMessage(JSON.stringify({ id: ++nextId, method: 'exit', args: [code, signal, trace] }))
  }
  const names = {
    delay: 'Timeout', fs: 'FSReqCallback', watch: 'FSEventWrap', file: 'FSReqCallback',
    fetch: 'HTTPRequest', socket: 'Socket', random: 'RandomBytesRequest',
  }
  request.resources = () => ResourceReference.names().concat(
    [...pending.values()].filter(task => task.tracked).map(task => names[task.method] ?? 'HostFunction'),
  )
  return request
}

export function installTimers(request) {
  let sequence = 0
  const timers = new Map()
  function schedule(repeat, fn, delay = 0, ...args) {
    if (typeof fn !== 'function') throw new TypeError('Expected a function')
    const id = ++sequence
    const ms = Math.max(1, Math.min(Math.trunc(Number(delay)) || 0, 2147483647))
    function start() {
      const task = request('delay', [ms])
      timers.set(id, task)
      task.promise.then(() => {
        if (!timers.has(id)) return
        if (repeat) start()
        else timers.delete(id)
        fn(...args)
      }).catch(error => {
        clear(id)
        uncaught(error)
      })
    }
    start()
    return id
  }
  function clear(id) {
    if (id instanceof Timeout) {
      id.close()
      return
    }
    if (typeof id === 'string') id = Number(id)
    timers.get(id)?.cancel()
    timers.delete(id)
  }
  class Timeout {
    #referenced = true
    constructor(repeat, fn, delay, args) {
      if (typeof fn !== 'function') throw new TypeError('Expected a callback')
      this.start = () => schedule(repeat, () => fn.apply(this, args), delay)
      this.id = this.start()
    }
    ref() {
      this.#referenced = true
      return this
    }
    unref() {
      this.#referenced = false
      return this
    }
    hasRef() {
      return this.#referenced
    }
    refresh() {
      if (!this.cleared) {
        clear(this.id)
        this.id = this.start()
      }
      return this
    }
    close() {
      clear(this.id)
      this.cleared = true
      return this
    }
    [Symbol.toPrimitive]() {
      return this.id
    }
    [Symbol.dispose]() {
      this.close()
    }
  }
  const timersApi = {
    setTimeout: schedule.bind(null, false),
    setInterval: schedule.bind(null, true),
    setImmediate: (fn, ...args) => schedule(false, fn, 0, ...args),
    clearTimeout: clear,
    clearInterval: clear,
    clearImmediate: clear,
  }
  Object.assign(globalThis, timersApi)
  return {
    ...timersApi,
    setTimeout: (fn, delay, ...args) => new Timeout(false, fn, delay, args),
    setInterval: (fn, delay, ...args) => new Timeout(true, fn, delay, args),
    setImmediate: (fn, ...args) => new Timeout(false, fn, 0, args),
  }
}
