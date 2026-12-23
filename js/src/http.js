import EventEmitter from '@jspm/core/nodelibs/events'
import { IncomingMessage, OutgoingMessage } from './http-server'
import { proxyOption } from './proxy'
import { transportOptions } from './fetch'
import { tlsPolicy } from './tls-context'

// 请求并发在 JS 侧排队，底层连接与证书策略始终归宿主的 HTTP 客户端管理。
class Agent extends EventEmitter {
  static defaultMaxSockets = Infinity
  #active = new Set()
  #queue = []

  constructor(options = {}) {
    super()
    this.options = { ...options }
    this.protocol = 'http:'
    this.defaultPort = 80
    this.keepAlive = !!options.keepAlive
    this.maxSockets = options.maxSockets ?? Infinity
    this.maxTotalSockets = options.maxTotalSockets ?? Infinity
    this.maxFreeSockets = options.maxFreeSockets ?? 256
    this.scheduling = options.scheduling ?? 'lifo'
    if (!(this.maxSockets > 0 && this.maxTotalSockets > 0)) throw new RangeError('Invalid agent limit')
  }

  getName({ host, hostname, port, localAddress, family, socketPath }) {
    return (host ?? hostname ?? 'localhost') + ':' + (port ?? this.defaultPort) + ':' +
      (localAddress ?? '') + (family ? ':' + family : '') + (socketPath ? ':' + socketPath : '')
  }

  get requests() {
    const pending = Object.create(null)
    for (const item of this.#queue) (pending[item.key] ??= []).push(item.request)
    return pending
  }

  get totalSocketCount() {
    return this.#active.size
  }

  addRequest(request, options) {
    const item = { key: this.getName(options), request }
    this.#queue.push(item)
    this.#drain()
  }

  #drain() {
    for (const item of [...this.#queue]) {
      if (this.#active.size >= this.maxTotalSockets) return
      const active = [...this.#active].filter(other => other.key === item.key).length
      if (active >= this.maxSockets) continue
      this.#queue.splice(this.#queue.indexOf(item), 1)
      if (item.request.destroyed) continue
      this.#active.add(item)
      item.request._dispatch().finally(() => {
        this.#active.delete(item)
        this.#drain()
      })
    }
  }

  destroy() {
    for (const item of [...this.#queue.splice(0), ...this.#active]) item.request.destroy()
  }
}

class SecureAgent extends Agent {
  constructor(options) {
    super(options)
    this.protocol = 'https:'
    this.defaultPort = 443
  }
}

function parseOptions(protocol, input, options) {
  let url
  if (typeof input === 'string' || input instanceof URL) {
    url = new URL(input)
    options ??= {}
  } else {
    options = { ...input, ...options }
    const host = options.hostname ?? options.host ?? 'localhost'
    const authority = host.includes(':') && !host.startsWith('[') && host.split(':').length > 2 ? '[' + host + ']' : host
    url = new URL((options.protocol ?? protocol) + '//' + authority)
  }
  if (url.protocol !== protocol || (options.protocol && options.protocol !== protocol)) throw new TypeError('Incorrect protocol')
  if (options.hostname || options.host) url.hostname = options.hostname ?? options.host
  if (options.port !== undefined) url.port = options.port
  if (options.path) {
    const query = options.path.indexOf('?')
    url.pathname = query < 0 ? options.path : options.path.slice(0, query)
    url.search = query < 0 ? '' : options.path.slice(query)
  }
  return { url, options }
}

export function httpClient(protocol) {
  const Type = protocol === 'https:' ? SecureAgent : Agent
  const globalAgent = new Type({ keepAlive: true })
  class ClientRequest extends OutgoingMessage {
    #controller = new AbortController()
    #chunks = []
    #size = 0
    #timeout
    #url
    #tls

    constructor(input, options, callback) {
      super({ autoDestroy: false })
      if (typeof options === 'function') {
        callback = options
        options = undefined
      }
      const parsed = parseOptions(protocol, input, options)
      options = parsed.options
      const url = this.#url = parsed.url
      this.method = String(options.method ?? 'GET').toUpperCase()
      this.path = url.pathname + url.search
      this.host = url.hostname
      this.protocol = protocol
      this.aborted = false
      this.agent = options.agent === false ? new Type() : options.agent ?? api.globalAgent
      if (this.agent.protocol !== protocol) throw new TypeError('Incorrect agent protocol')
      if (protocol === 'https:') this.#tls = tlsPolicy({ ...this.agent.options, ...options })
      for (const [name, value] of Object.entries(options.headers ?? {})) this.setHeader(name, value)
      if (callback) this.once('response', callback)
      if (options.timeout) this.setTimeout(options.timeout)
      if (options.signal) {
        const abort = () => this.destroy(Object.assign(new Error('The operation was aborted'), { code: 'ABORT_ERR', name: 'AbortError' }))
        if (options.signal.aborted) queueMicrotask(abort)
        else options.signal.addEventListener('abort', abort, { once: true })
        this.once('close', () => options.signal.removeEventListener('abort', abort))
      }
    }

    setTimeout(delay, listener) {
      clearTimeout(this.#timeout)
      if (delay) this.#timeout = setTimeout(() => this.emit('timeout'), delay)
      if (listener) this.once('timeout', listener)
      return this
    }

    clearTimeout() {
      return this.setTimeout(0)
    }

    abort() {
      if (this.aborted) return
      this.aborted = true
      queueMicrotask(() => this.emit('abort'))
      this.destroy()
    }

    _destroy(error, done) {
      clearTimeout(this.#timeout)
      this.#controller.abort()
      done(error)
    }

    _write(chunk, encoding, done) {
      if (this.#size + chunk.length > 1024 * 1024) return done(new RangeError('Request body too large'))
      this.headersSent = true
      this.#chunks.push(Buffer.from(chunk))
      this.#size += chunk.length
      done()
    }

    _final(done) {
      this.headersSent = true
      this.agent.addRequest(this, { host: this.host, port: this.#url.port || this.agent.defaultPort })
      done()
    }

    async _dispatch() {
      try {
        const result = await fetch(this.#url, {
          method: this.method,
          headers: this.getHeaders(),
          body: this.#chunks.length ? Buffer.concat(this.#chunks) : null,
          signal: this.#controller.signal,
          [proxyOption]: this.agent.options?.proxyEnv,
          [transportOptions]: this.#tls,
        })
        const bytes = Buffer.from(await result.arrayBuffer())
        if (this.destroyed) return
        const response = new IncomingMessage(null)
        response.headers = Object.fromEntries(result.headers)
        response.rawHeaders = Object.entries(response.headers).flat()
        response.statusCode = result.status
        response.statusMessage = result.statusText
        response.complete = true
        response.req = this
        this.res = response
        response.push(bytes)
        response.push(null)
        response.once('close', () => this.destroy())
        if (!this.emit('response', response)) response.resume()
      } catch (error) {
        if (!this.destroyed) this.destroy(error)
      } finally {
        clearTimeout(this.#timeout)
        this.#chunks = []
      }
    }
  }
  function request(...args) {
    return new ClientRequest(...args)
  }
  const api = { Agent: Type, ClientRequest, globalAgent, request, get: (...args) => request(...args).end() }
  return api
}
