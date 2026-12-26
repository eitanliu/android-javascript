import { addAbortListener } from './event-target'
import { constructorNames } from './properties'
import { invalidArgumentType } from './platform-operations'

class AbortError extends Error {
  constructor(signal) {
    super('The operation was aborted', { cause: signal.reason })
    this.code = 'ABORT_ERR'
    this.name = 'AbortError'
  }
}

// 校验顺序及属性读取次数对传入 getter 的调用者可见。信号的实际取消状态在校验后读取。
function validate(delay, options) {
  if (delay !== undefined && typeof delay !== 'number') invalidArgumentType('delay', 'of type number', delay)
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    invalidArgumentType('options', 'of type object', options)
  }
  if (options.signal !== undefined) {
    const signal = options.signal
    if (signal !== undefined && (!signal || typeof signal !== 'object' || !('aborted' in signal))) {
      invalidArgumentType('options.signal', 'an instance of AbortSignal', signal)
    }
  }
  if (options.ref !== undefined) {
    const ref = options.ref
    if (typeof ref !== 'boolean') invalidArgumentType('options.ref', 'of type boolean', ref)
  }
}

function listen(signal, cancel, once) {
  if (signal instanceof AbortSignal) addAbortListener(signal, cancel)
  else signal.addEventListener('abort', cancel, { once })
}

function wait(delay, value, options = {}, immediate = false) {
  try {
    validate(delay, options)
  } catch (error) {
    return Promise.reject(error)
  }
  const { signal, ref = true } = options
  if (signal?.aborted) return Promise.reject(new AbortError(signal))
  const { promise, resolve, reject } = Promise.withResolvers()
  const timer = immediate ? setImmediate(resolve, value) : setTimeout(resolve, delay, value)
  const clear = immediate ? clearImmediate : clearTimeout
  if (!ref) timer.unref()
  if (!signal) return promise
  function cancel() {
    clear(timer)
    reject(new AbortError(signal))
  }
  try {
    listen(signal, cancel, false)
  } catch (error) {
    clear(timer)
    throw error
  }
  return promise.finally(() => signal.removeEventListener('abort', cancel))
}

const schedulerKey = Symbol('kScheduler')

function validateScheduler(value) {
  if (!value[schedulerKey]) {
    throw Object.assign(new TypeError('Value of "this" must be of type Scheduler'), { code: 'ERR_INVALID_THIS' })
  }
}

class Scheduler {
  constructor() {
    throw Object.assign(new TypeError('Illegal constructor'), { code: 'ERR_ILLEGAL_CONSTRUCTOR' })
  }

  wait(delay, options) {
    validateScheduler(this)
    return wait(delay, undefined, options)
  }

  yield() {
    validateScheduler(this)
    return wait(0, undefined, {}, true)
  }
}

constructorNames({ Scheduler, AbortError })
const scheduler = Object.create(Scheduler.prototype)
scheduler[schedulerKey] = true

export const timerPromises = {
  setTimeout: (delay, value, options = {}) => wait(delay, value, options),
  setImmediate: (value, options = {}) => wait(0, value, options, true),
  async *setInterval(delay, value, options = {}) {
    validate(delay, options)
    const { signal, ref = true } = options
    if (signal?.aborted) throw new AbortError(signal)
    let ticks = 0
    let wake
    const timer = setInterval(() => {
      ticks++
      wake?.()
    }, delay)
    if (!ref) timer.unref()
    function cancel() {
      clearInterval(timer)
      wake?.()
    }
    try {
      if (signal) listen(signal, cancel, true)
      while (!signal?.aborted || ticks) {
        if (!ticks) await new Promise(resolve => { wake = resolve })
        wake = undefined
        if (ticks) {
          ticks--
          yield value
        }
      }
      throw new AbortError(signal)
    } finally {
      clearInterval(timer)
      signal?.removeEventListener('abort', cancel)
    }
  },
  scheduler,
}
