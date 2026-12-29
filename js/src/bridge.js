import { uncaught } from './session-process'
import { beginTurn, endTurn } from './diagnostics'
import { ResourceReference } from './resources'
import { ownedResource } from './async-hooks'
import { invalidArgumentType } from './platform-operations'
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
    const { id, error, code, result, progress, binary = 0 } = JSON.parse(data)
    const task = pending.get(id)
    if (!task) return
    beginTurn()
    if (progress !== undefined) {
      let skip
      try {
        skip = task.progress?.(progress) === false
      } finally {
        // connect 的监听器可在尝试前销毁套接字。仅对尚未取消的请求放行本次连接。
        if (task.method === 'socket' && progress?.confirm && pending.has(id)) {
          port.postMessage(JSON.stringify({ id, method: 'confirmSocket', skip: skip || undefined }))
        }
        Promise.resolve().then(endTurn)
      }
      return
    }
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

  function request(method, args, buffers, progress) {
    const id = ++nextId
    const promise = new Promise((resolve, reject) => {
      if (terminated) throw new Error('Session exited')
      const data = JSON.stringify({ id, method, args, binary: buffers?.length || undefined })
      // 同一消息的二进制块和引用表连续交给同一端口，接收端按数量校验后一起交付。
      if (buffers) for (const bytes of buffers) port.postMessage(bytes)
      port.postMessage(data)
      Promise.resolve().then(endTurn)
      const tracked = method !== 'delay' && (!['socket', 'inspectorSocket'].includes(method) || !['read', 'accept'].includes(args[0]))
        && (method !== 'worker' || !['read', 'receive'].includes(args[0]))
        && (method !== 'context' || args[0] !== 'receive')
      pending.set(id, { resolve, reject, method, tracked, progress })
    })
    function cancel(reason) {
      const task = pending.get(id)
      if (pending.delete(id)) {
        if (reason !== undefined) task.reject(reason)
        port.postMessage(JSON.stringify({ id, method: 'cancel' }))
        request.onIdle?.()
      }
    }
    function unref() {
      const task = pending.get(id)
      if (task) task.tracked = false
    }
    return { id, promise, cancel, unref }
  }
  // 需要先等待文件提交的子进程预留逻辑编号，实际启动请求仍按发送顺序分配端口编号。
  request.reserveId = () => ++nextId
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

// 在异步资源恢复调用方上下文之前报告同步异常，保留 bind 或 enter 刚刚进入的域。
function dispatchCallback(fn, receiver, args) {
  try {
    Reflect.apply(fn, receiver, args)
  } catch (error) {
    uncaught(error, globalThis.process?.domain)
  }
}

export function queueCallback(type, fn, args = []) {
  if (typeof fn !== 'function') {
    throw Object.assign(new TypeError('Expected a function'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  const resource = ownedResource(type)
  const domain = globalThis.process?.domain
  Promise.resolve().then(() => {
    try {
      resource.runInAsyncScope(dispatchCallback, undefined, fn, undefined, args)
    } finally {
      resource.emitDestroy()
    }
  }).catch(error => uncaught(error, domain))
}

export function installTimers(request) {
  const handles = new Map()
  const timers = new WeakMap()
  const warned = new Set()

  function duration(value) {
    if (value === undefined) return 1
    const ms = +value
    if (ms >= 1 && ms <= 2147483647) return ms
    let reason
    let type
    if (ms > 2147483647) {
      reason = 'does not fit into a 32-bit signed integer.'
      type = 'TimeoutOverflowWarning'
    } else if (ms < 0 && !warned.has('negative')) {
      warned.add('negative')
      reason = 'is a negative number.'
      type = 'TimeoutNegativeWarning'
    } else if (Number.isNaN(ms) && !warned.has('nan')) {
      warned.add('nan')
      reason = 'is not a number.'
      type = 'TimeoutNaNWarning'
    }
    if (type) process.emitWarning(ms + ' ' + reason + '\nTimeout duration was set to 1.', type)
    return 1
  }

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
    handle._destroyed = false
    if (!state.resource) {
      state.resource = ownedResource(state.type, handle)
      state.id = state.resource.asyncId()
    }
    state.reference.start()
    const task = state.task = request('delay', [Math.trunc(state.delay)])
    task.promise.then(() => {
      if (state.task !== task) return
      state.task = null
      if (state.type === 'Immediate') {
        handle._destroyed = true
        releaseImmediate(state)
      }
      try {
        const fn = state.type === 'Immediate' ? handle._onImmediate : handle._onTimeout
        if (fn) state.resource.runInAsyncScope(dispatchCallback, undefined, fn, handle, state.args)
      } finally {
        if (!state.task && !state.cleared) {
          if (state.type === 'Timeout' && handle._repeat && handle._idleTimeout !== -1 && handle._onTimeout) {
            handle._idleTimeout = state.delay = duration(handle._repeat)
            schedule(handle, state)
          } else {
            handle._destroyed = true
            stop(state)
          }
        }
      }
    }).catch(error => {
      handle._destroyed = true
      stop(state)
      uncaught(error, handle.domain)
    })
  }

  // Timeout 和 Interval 可以互相清除。Immediate 只接受对应句柄，不能误取消同编号的定时器。
  function clear(handle, type) {
    const state = timers.get(handle)
    if (!state || state.type !== type || state.cleared || state.finished) return
    if (type === 'Immediate') {
      releaseImmediate(state)
      handle._onImmediate = undefined
    } else {
      handle._idleTimeout = -1
      handle._onTimeout = undefined
    }
    handle._destroyed = true
    state.cleared = true
    stop(state)
  }

  function clearTimer(value) {
    const byId = typeof value === 'number' || typeof value === 'string'
    clear(byId ? handles.get(String(value)) : value, 'Timeout')
  }

  function initialize(handle, type, args, delay, referenced) {
    if (globalThis.process?.domain) handle.domain = process.domain
    const reference = new ResourceReference(type)
    if (!referenced) reference.unref()
    const state = { type, args: args ?? [], delay, reference, referenced }
    timers.set(handle, state)
    state.resource = ownedResource(type, handle)
    state.id = state.resource.asyncId()
    return state
  }

  function setReferenced(handle, value) {
    const state = timers.get(handle)
    if (!state.finished && !!state.referenced !== value) {
      state.referenced = value
      if (value) state.reference.ref()
      else state.reference.unref()
    }
    return handle
  }

  // 直接构造 Timeout 只创建计时资源，由公开工厂或 refresh 启动。
  class Timeout {
    constructor(fn, delay, args, repeat, referenced) {
      const ms = duration(delay)
      this._idleTimeout = ms
      this._repeat = repeat ? ms : null
      this._onTimeout = fn
      this._destroyed = false
      initialize(this, 'Timeout', args, ms, referenced)
    }
    refresh() {
      const state = timers.get(this)
      if (!state.cleared) schedule(this, state)
      return this
    }
    unref() {
      return setReferenced(this, false)
    }
    ref() {
      return setReferenced(this, true)
    }
    hasRef() {
      return timers.get(this).referenced
    }
  }
  Timeout.prototype.close = function () {
    clear(this, 'Timeout')
    return this
  }
  Timeout.prototype[Symbol.dispose] = function () {
    clear(this, 'Timeout')
  }
  Timeout.prototype[Symbol.toPrimitive] = function () {
    // 只有实际发生过原始值转换的活跃句柄才能按数字或原样的十进制字符串清除。
    const state = timers.get(this)
    if (state.resource) handles.set(String(state.id), this)
    return state.id
  }

  class Immediate {
    constructor(fn, args) {
      this._onImmediate = fn
      this._destroyed = false
      schedule(this, initialize(this, 'Immediate', args, 1, true))
    }
    ref() {
      return setReferenced(this, true)
    }
    unref() {
      return setReferenced(this, false)
    }
    hasRef() {
      return !!timers.get(this).referenced
    }
  }
  Immediate.prototype[Symbol.dispose] = function () {
    clear(this, 'Immediate')
  }

  function timeout(fn, ms, args, repeat) {
    if (typeof fn !== 'function') invalidArgumentType('callback', 'of type function', fn)
    const handle = new Timeout(fn, ms, args, repeat, true)
    schedule(handle, timers.get(handle))
    return handle
  }

  constructorNames({ Timeout, Immediate })
  // 这些全局入口在 Node 中是可构造的普通函数。注册返回调度句柄，清理保持隐式返回值。
  const api = {
    setTimeout: function (fn, delay, ...args) {
      return timeout(fn, delay, args, false)
    },
    setInterval: function (fn, delay, ...args) {
      return timeout(fn, delay, args, true)
    },
    setImmediate: function (fn, ...args) {
      if (typeof fn !== 'function') invalidArgumentType('callback', 'of type function', fn)
      return new Immediate(fn, args)
    },
    clearTimeout: function (value) {
      clearTimer(value)
    },
    clearInterval: function (value) {
      clearTimer(value)
    },
    clearImmediate: function (value) {
      clear(value, 'Immediate')
    },
  }
  constructorNames(api)
  Object.assign(globalThis, api)
  return api
}
