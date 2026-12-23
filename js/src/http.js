import EventEmitter from '@jspm/core/nodelibs/events'
import { Readable } from '@jspm/core/nodelibs/stream'

export function httpClient(protocol) {
  function request(input, options, callback) {
    if (typeof options === 'function') {
      callback = options
      options = {}
    }
    let url
    if (typeof input === 'string' || input instanceof URL) {
      url = new URL(input)
      options ??= {}
    } else {
      options = { ...input, ...options }
      const host = options.hostname ?? options.host ?? 'localhost'
      url = new URL((options.protocol ?? protocol) + '//' + host)
    }
    if (url.protocol !== protocol) throw new TypeError('Incorrect protocol')
    if (options.port) url.port = options.port
    if (options.path) {
      const query = options.path.indexOf('?')
      url.pathname = query < 0 ? options.path : options.path.slice(0, query)
      url.search = query < 0 ? '' : options.path.slice(query)
    }
    const req = new EventEmitter()
    const headers = new Headers(options.headers)
    const controller = new AbortController()
    const chunks = []
    let length = 0
    let ended = false
    if (callback) req.once('response', callback)
    req.setHeader = (name, value) => headers.set(name, value)
    req.getHeader = name => headers.get(name)
    req.destroy = req.abort = () => controller.abort()
    req.write = (chunk, encoding, callback) => {
      if (ended) throw new Error('Write after end')
      if (typeof encoding === 'function') {
        callback = encoding
        encoding = undefined
      }
      const bytes = Buffer.from(chunk, encoding)
      if (length + bytes.length > 1024 * 1024) throw new RangeError('Request body too large')
      length += bytes.length
      chunks.push(bytes)
      if (callback) queueMicrotask(callback)
      return true
    }
    req.end = (chunk, encoding, done) => {
      if (typeof chunk === 'function') done = chunk
      else if (chunk != null) req.write(chunk, typeof encoding === 'string' ? encoding : undefined)
      if (typeof encoding === 'function') done = encoding
      if (ended) return req
      ended = true
      fetch(url, {
        method: options.method,
        headers,
        body: chunks.length ? Buffer.concat(chunks) : null,
        signal: controller.signal,
      }).then(async result => {
        const bytes = Buffer.from(await result.arrayBuffer())
        const response = new Readable({
          read() {
            this.push(bytes)
            this.push(null)
          },
        })
        response.headers = Object.fromEntries(result.headers)
        response.statusCode = result.status
        response.statusMessage = result.statusText
        req.emit('response', response)
      }).catch(error => req.emit('error', error))
      queueMicrotask(() => {
        req.emit('finish')
        done?.()
      })
      return req
    }
    return req
  }
  return {
    request,
    get: (...args) => request(...args).end(),
  }
}
