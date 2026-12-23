import EventEmitter from '@jspm/core/nodelibs/events'

function abortError(signal) {
  return Object.assign(new Error('The operation was aborted'), {
    name: 'AbortError', code: 'ABORT_ERR', cause: signal.reason,
  })
}

const emit = EventEmitter.prototype.emit
EventEmitter.prototype.emit = function (name, ...args) {
  if (name === 'error' && !this.listenerCount(name) && !(args[0] instanceof Error)) {
    throw Object.assign(new Error('Unhandled error. (' + String(args[0]) + ')'), {
      code: 'ERR_UNHANDLED_ERROR', context: args[0],
    })
  }
  return emit.call(this, name, ...args)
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
