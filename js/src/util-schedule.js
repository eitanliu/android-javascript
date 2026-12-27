import { inspect } from 'node-inspect-extracted'
import { failure, invalidArgumentType } from './platform-operations'
import { addAbortListener } from './event-target'

function integer(value, name, min, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number') invalidArgumentType(name, 'of type number', value)
  if (Number.isSafeInteger(value) && value >= min && value <= max) return
  const expected = Number.isInteger(value) ? '>= ' + min + ' && <= ' + max : 'an integer'
  throw failure(RangeError, 'ERR_OUT_OF_RANGE',
    'The value of "' + name + '" is out of range. It must be ' + expected + '. Received ' + inspect(value))
}

function boolean(value, key) {
  if (typeof value !== 'boolean') invalidArgumentType('options.' + key, 'of type boolean', value)
}

function aborted(reason, message = 'The operation was aborted') {
  const error = reason === undefined ? new Error(message) : new Error(message, { cause: reason })
  return Object.assign(error, { name: 'AbortError', code: 'ABORT_ERR' })
}

// 两种包装器共享等待队列的取消、定时器引用和函数元数据。正在执行的用户代码不受 cancel 影响。
function schedule(fn, call, signal, reset, methods) {
  if (signal !== undefined && typeof signal?.aborted !== 'boolean') {
    invalidArgumentType('options.signal', 'an instance of AbortSignal', signal)
  }
  if (signal?.aborted) throw aborted(signal.reason)
  const queue = []
  let referenced = true
  let timer
  let stopped
  function clear() {
    clearTimeout(timer)
    timer = undefined
  }
  function reject(error) {
    for (const pending of queue.splice(0)) pending.reject(error)
  }
  function cancel(reason) {
    clear()
    reset?.()
    reject(stopped ?? aborted(reason))
  }
  if (signal) addAbortListener(signal, () => {
    stopped = aborted(signal.reason)
    cancel()
  })
  function later(callback, delay) {
    clear()
    timer = setTimeout(() => {
      timer = undefined
      callback()
    }, delay)
    if (!referenced) timer.unref()
  }
  Object.assign(call, {
    cancel, ...methods,
    ref() {
      referenced = true
      timer?.ref()
      return call
    },
    unref() {
      referenced = false
      timer?.unref()
      return call
    },
  })
  Object.defineProperties(call, {
    name: { value: fn.name, configurable: true },
    length: { value: fn.length, configurable: true },
    pending: { get: () => queue.at(-1)?.promise ?? null },
    pendingCount: { get: () => queue.length },
  })
  return { queue, reject, clear, later, get timer() { return timer }, get stopped() { return stopped } }
}

function validate(fn, wait, name, options) {
  if (typeof fn !== 'function') invalidArgumentType('fn', 'of type function', fn)
  integer(wait, name, 0, 2147483647)
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    invalidArgumentType('options', 'of type object', options)
  }
}

export function debounce(fn, wait, options = {}) {
  validate(fn, wait, 'wait', options)
  const { leading = false, rejectOnCancel = false, signal } = options
  boolean(leading, 'leading')
  boolean(rejectOnCancel, 'rejectOnCancel')
  let args
  const state = schedule(fn, call, signal, () => { args = undefined }, { flush })
  function invoke(tasks) {
    const input = args
    args = undefined
    try {
      const value = Reflect.apply(fn, call, input)
      for (const task of tasks) task.resolve(value)
    } catch (error) {
      for (const task of tasks) task.reject(error)
    }
  }
  function flush() {
    if (!state.queue.length) return
    state.clear()
    invoke(state.queue.splice(0))
  }
  function call(...input) {
    if (state.stopped) return Promise.reject(state.stopped)
    const first = !state.timer && leading
    if (state.queue.length) {
      call.pending.catch(() => {})
      if (rejectOnCancel) state.reject(aborted(undefined, 'The debounced call was superseded'))
    }
    args = input
    state.later(flush, wait)
    const task = Promise.withResolvers()
    if (first) invoke([task])
    else state.queue.push(task)
    return task.promise
  }
  return call
}

export function throttle(fn, limit, interval, options = {}) {
  if (typeof fn !== 'function') invalidArgumentType('fn', 'of type function', fn)
  integer(limit, 'limit', 1)
  validate(fn, interval, 'interval', options)
  const { concurrency = Infinity, maxPending = Infinity, overflow = 'queue', signal, strict = false } = options
  if (concurrency !== Infinity) integer(concurrency, 'options.concurrency', 1)
  if (maxPending !== Infinity) integer(maxPending, 'options.maxPending', 0)
  if (overflow !== 'queue' && overflow !== 'drop') {
    throw failure(TypeError, 'ERR_INVALID_ARG_VALUE',
      "The property 'options.overflow' must be one of: 'queue', 'drop'. Received " + inspect(overflow))
  }
  boolean(strict, 'strict')
  let active = 0
  const ticks = []
  const state = schedule(fn, call, signal, () => { ticks.length = 0 }, { hasImmediateCapacity })
  Object.defineProperty(call, 'activeCount', { get: () => active })

  // 普通限流在窗口结束时全部放行，严格模式下按每次实际启动时间分别释放额度。
  function remaining(now) {
    if (strict) {
      while (ticks.length && now - ticks[0] >= interval) ticks.shift()
    } else if (ticks.length && now - ticks[0] >= interval) ticks.length = 0
    return ticks.length < limit ? 0 : ticks[0] + interval - now
  }
  function hasImmediateCapacity() {
    return !state.stopped && !state.queue.length && active < concurrency && !remaining(performance.now())
  }
  function complete() {
    active--
    drain()
  }
  function drain() {
    while (state.queue.length && active < concurrency) {
      const now = performance.now()
      const delay = remaining(now)
      if (delay) {
        if (!state.timer) state.later(drain, Math.ceil(delay))
        return
      }
      const task = state.queue.shift()
      ticks.push(now)
      active++
      let result
      try {
        result = Promise.resolve(Reflect.apply(fn, call, task.args))
      } catch (error) {
        result = Promise.reject(error)
      }
      task.resolve(result)
      result.then(complete, complete)
    }
  }
  function call(...args) {
    if (state.stopped) return Promise.reject(state.stopped)
    if (!hasImmediateCapacity() && (overflow === 'drop' || state.queue.length >= maxPending)) {
      const dropped = Promise.reject(failure(Error, 'ERR_THROTTLED', 'The call was dropped by the throttled function'))
      dropped.catch(() => {})
      return dropped
    }
    const task = Promise.withResolvers()
    state.queue.push({ ...task, args })
    drain()
    return task.promise
  }
  return call
}
