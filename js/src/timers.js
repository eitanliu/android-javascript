function abortError() {
  return Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
}

function wait(delay, value, { signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) throw abortError()
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel)
      resolve(value)
    }, delay)
    function cancel() {
      clearTimeout(timer)
      reject(abortError())
    }
    signal?.addEventListener('abort', cancel, { once: true })
  })
}

export const timerPromises = {
  setTimeout: wait,
  setImmediate: (value, options) => wait(0, value, options),
  async *setInterval(delay, value, options) {
    while (true) yield await wait(delay, value, options)
  },
  scheduler: {
    wait: (delay, options) => wait(delay, undefined, options),
    yield: () => wait(0),
  },
}
