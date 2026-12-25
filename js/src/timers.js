import { addAbortListener } from './event-target'
import { constructorNames } from './properties'

function abortError(signal) {
  return Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR', cause: signal.reason })
}

function validate(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      (options.ref !== undefined && typeof options.ref !== 'boolean') ||
      (options.signal !== undefined && typeof options.signal?.aborted !== 'boolean')) {
    throw Object.assign(new TypeError('Invalid timer options'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  if (options.signal?.aborted) throw abortError(options.signal)
}

function wait(delay, value, options = {}, immediate = false) {
  return new Promise((resolve, reject) => {
    validate(options)
    const { signal, ref = true } = options
    function complete() {
      signal?.removeEventListener('abort', cancel)
      resolve(value)
    }
    const timer = immediate ? setImmediate(complete) : setTimeout(complete, delay)
    if (!ref) timer.unref()
    function cancel() {
      if (immediate) clearImmediate(timer)
      else clearTimeout(timer)
      reject(abortError(signal))
    }
    if (signal) addAbortListener(signal, cancel)
  })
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

constructorNames({ Scheduler })
const scheduler = Object.create(Scheduler.prototype)
scheduler[schedulerKey] = true

export const timerPromises = {
  setTimeout: (delay, value, options = {}) => wait(delay, value, options),
  setImmediate: (value, options = {}) => wait(0, value, options, true),
  async *setInterval(delay, value, options = {}) {
    validate(options)
    const { signal, ref = true } = options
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
    if (signal) addAbortListener(signal, cancel)
    try {
      while (!signal?.aborted || ticks) {
        if (!ticks) await new Promise(resolve => { wake = resolve })
        wake = undefined
        if (ticks) {
          ticks--
          yield value
        }
      }
      throw abortError(signal)
    } finally {
      clearInterval(timer)
      signal?.removeEventListener('abort', cancel)
    }
  },
  scheduler,
}
