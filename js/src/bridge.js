import { uncaught } from './session-process'
import { beginTurn, endTurn } from './diagnostics'
import { ResourceReference } from './resources'
import { ownedResource } from './async-hooks'
import { constructorNames } from './properties'

export function connect(port) {
  let nextId = 0
  let terminated = false
  const pending = new Map()
  let parts = []
  port.onmessage = ({ data }) => {
    if (data instanceof ArrayBuffer) {
      parts.push(data)
      return
    }
    const buffers = parts
    parts = []
    const { id, error, code, result, binary = 0 } = JSON.parse(data)
    const task = pending.get(id)
    if (!task) return
    beginTurn()
    pending.delete(id)
    if (binary !== buffers.length) {
      task.reject(new Error('Incomplete message buffers'))
    } else if (error !== undefined) {
      const failure = new Error(error)
      if (code) failure.code = code
      task.reject(failure)
    } else {
      if (binary) Object.defineProperty(result, 'buffers', { value: buffers })
      task.resolve(result)
    }
    Promise.resolve().then(endTurn)
    request.onIdle?.()
  }

  function request(method, args, buffers) {
    const id = ++nextId
    const promise = new Promise((resolve, reject) => {
      if (terminated) throw new Error('Session exited')
      const data = JSON.stringify({ id, method, args, binary: buffers?.length || undefined })
      // 同一消息的二进制块和引用表连续交给同一端口，接收端按数量校验后一起交付。
      if (buffers) for (const bytes of buffers) port.postMessage(bytes)
      port.postMessage(data)
      Promise.resolve().then(endTurn)
      const tracked = method !== 'delay' && (method !== 'socket' || !['read', 'accept'].includes(args[0]))
        && (method !== 'worker' || !['read', 'receive'].includes(args[0]))
      pending.set(id, { resolve, reject, method, tracked })
    })
    function cancel() {
      if (pending.delete(id)) {
        port.postMessage(JSON.stringify({ id, method: 'cancel' }))
        request.onIdle?.()
      }
    }
    return { id, promise, cancel }
  }
  request.exit = (code, signal, trace) => {
    terminated = true
    port.postMessage(JSON.stringify({ id: ++nextId, method: 'exit', args: [code, signal, trace] }))
  }
  const names = {
    fs: 'FSReqCallback', watch: 'FSEventWrap', file: 'FSReqCallback',
    fetch: 'HTTPRequest', fetchStream: 'HTTPRequest', fetchRead: 'HTTPRequest', fetchWrite: 'HTTPRequest', fetchClose: 'HTTPRequest',
    socket: 'Socket', random: 'RandomBytesRequest',
  }
  request.resources = () => ResourceReference.names().concat(
    [...pending.values()].filter(task => task.tracked).map(task => names[task.method] ?? 'HostFunction'),
  )
  return request
}

export function queueCallback(type, fn, args = []) {
  if (typeof fn !== 'function') {
    throw Object.assign(new TypeError('Expected a function'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  const resource = ownedResource(type)
  const domain = globalThis.process?.domain
  Promise.resolve().then(() => {
    try {
      resource.runInAsyncScope(fn, undefined, ...args)
    } finally {
      resource.emitDestroy()
    }
  }).catch(error => uncaught(error, domain))
}

export function installTimers(request) {
  const handles = new Map()
  const timers = new WeakMap()

  function releaseImmediate(state) {
    state.referenced = false
    state.finished = true
    state.reference.unref()
  }

  function stop(state) {
    handles.delete(String(state.id))
    state.task?.cancel()
    state.task = null
    state.reference.stop()
    state.resource?.emitDestroy()
    state.resource = null
  }

  function schedule(handle, state) {
    state.task?.cancel()
    if (!state.resource) {
      state.resource = ownedResource(state.type, handle)
      state.id = state.resource.asyncId()
      state.reference.start()
    }
    const task = state.task = request('delay', [state.delay])
    task.promise.then(() => {
      if (state.task !== task) return
      state.task = null
      if (state.type === 'Immediate') releaseImmediate(state)
      try {
        state.resource.runInAsyncScope(state.fn, handle, ...state.args)
      } finally {
        if (!state.task && !state.cleared) {
          if (state.repeat) schedule(handle, state)
          else stop(state)
        }
      }
    }).catch(error => {
      stop(state)
      uncaught(error, handle.domain)
    })
  }

  // Timeout 和 Interval 可以互相清除。Immediate 只接受对应句柄，不能误取消同编号的定时器。
  function clear(handle, type) {
    const state = timers.get(handle)
    if (!state || state.type !== type || state.cleared || state.finished) return
    if (type === 'Immediate') releaseImmediate(state)
    state.cleared = true
    stop(state)
  }

  function clearTimer(value) {
    const byId = typeof value === 'number' || typeof value === 'string'
    clear(byId ? handles.get(String(value)) : value, 'Timeout')
  }

  class Timer {
    constructor(type, repeat, fn, delay, args) {
      if (typeof fn !== 'function') {
        throw Object.assign(new TypeError('Expected a callback'), { code: 'ERR_INVALID_ARG_TYPE' })
      }
      const ms = Number(delay)
      if (globalThis.process?.domain) this.domain = process.domain
      const state = {
        type, repeat, fn, args, delay: ms >= 1 && ms <= 2147483647 ? Math.trunc(ms) : 1,
        reference: new ResourceReference(type), referenced: true,
      }
      timers.set(this, state)
      schedule(this, state)
    }
    ref() {
      const state = timers.get(this)
      if (state.finished) return this
      state.referenced = true
      state.reference.ref()
      return this
    }
    unref() {
      const state = timers.get(this)
      state.referenced = false
      state.reference.unref()
      return this
    }
    hasRef() {
      return timers.get(this).referenced
    }
  }

  class Timeout extends Timer {
    constructor(repeat, fn, delay, args) {
      super('Timeout', repeat, fn, delay, args)
    }
    refresh() {
      const state = timers.get(this)
      if (!state.cleared) schedule(this, state)
      return this
    }
    close() {
      clear(this, 'Timeout')
      return this
    }
    [Symbol.dispose]() {
      clear(this, 'Timeout')
    }
    [Symbol.toPrimitive]() {
      // 只有实际发生过原始值转换的活跃句柄才能按数字或原样的十进制字符串清除。
      const state = timers.get(this)
      if (state.resource) handles.set(String(state.id), this)
      return state.id
    }
  }

  class Immediate extends Timer {
    constructor(fn, args) {
      super('Immediate', false, fn, 1, args)
    }
    [Symbol.dispose]() {
      clear(this, 'Immediate')
    }
  }

  constructorNames({ Timeout, Immediate })
  const api = {
    setTimeout: (fn, delay, ...args) => new Timeout(false, fn, delay, args),
    setInterval: (fn, delay, ...args) => new Timeout(true, fn, delay, args),
    setImmediate: (fn, ...args) => new Immediate(fn, args),
    clearTimeout: value => clearTimer(value),
    clearInterval: value => clearTimer(value),
    clearImmediate: value => clear(value, 'Immediate'),
  }
  Object.assign(globalThis, api)
  return api
}
