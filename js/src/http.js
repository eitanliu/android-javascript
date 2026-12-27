import EventEmitter from './events'
import { enumerableMethods } from './server'
import { constructorNames } from './properties'
import { IncomingMessage, OutgoingMessage, addHttpFields, httpInteger, maxHeaders, validateHeaderName } from './http-server'
import { proxyOption } from './proxy'
import { createFetch, httpFields, socketOptions, transportOptions } from './fetch'
import { tlsPolicy } from './tls-context'
import { exchangeHttp } from './http-socket'
import { securePoolName } from './https-pool'
import { checkServerIdentity } from './certificates'
import { isIP } from './addresses'
import { invalidArgumentType } from './platform-operations'

const sessionIds = new WeakMap()
let nextSessionId = 1

// 默认请求由宿主 HTTP 客户端建连，显式套接字额外校验目标与证书策略。
class Agent extends EventEmitter {
  static defaultMaxSockets = Infinity
  #active = new Set()
  #queue = []

  constructor(options) {
    super()
    options ??= {}
    this.options = { ...options }
    this.protocol = 'http:'
    this.defaultPort = 80
    this.keepAlive = !!options.keepAlive
    this.keepAliveMsecs = options.keepAliveMsecs ?? 1000
    const buffer = options.agentKeepAliveTimeoutBuffer
    this.agentKeepAliveTimeoutBuffer = typeof buffer === 'number' && buffer >= 0 ? buffer : 1000
    this.sockets = Object.create(null)
    this.freeSockets = Object.create(null)
    this.requests = Object.create(null)
    this.totalSocketCount = 0
    this.maxSockets = options.maxSockets ?? Infinity
    this.maxTotalSockets = options.maxTotalSockets ?? Infinity
    this.maxFreeSockets = options.maxFreeSockets ?? 256
    this.scheduling = options.scheduling ?? 'lifo'
    if (!(this.maxSockets > 0 && this.maxTotalSockets > 0)) throw new RangeError('Invalid agent limit')
  }

  getName({ host, port, localAddress, family, socketPath } = {}) {
    return (host || 'localhost') + ':' + (port || '') + ':' +
      (localAddress || '') + (family === 4 || family === 6 ? ':' + family : '') + (socketPath ? ':' + socketPath : '')
  }

  #updateCount() {
    // 外部请求以已分配的套接字计数；宿主 HTTP 请求仍按活动任务计数。
    const active = new Set()
    for (const item of this.#active) {
      if (!item.external) active.add(item.request.socket ?? item.request)
      else if (item.socket) active.add(item.socket)
    }
    for (const group of Object.values(this.sockets)) for (const socket of group) active.add(socket)
    this.totalSocketCount = active.size
  }

  createConnection(...args) {
    const protocol = this.protocol === 'https:' ? 'tls' : 'net'
    return globalThis.require('node:' + protocol).connect(...args)
  }

  createSocket(request, options, callback) {
    const settings = { ...options, ...this.options }
    const key = this.getName(settings)
    let completed = false
    const created = (error, socket) => {
      if (completed) return
      completed = true
      if (error) return callback(error)
      const group = this.sockets[key] ??= []
      group.push(socket)
      this.#updateCount()
      const release = () => {
        socket.off('close', release)
        socket.off('agentRemove', release)
        this.removeSocket(socket, settings)
      }
      socket.once('close', release)
      socket.once('agentRemove', release)
      callback(null, socket)
    }
    const socket = this.createConnection(settings, created)
    if (socket) created(null, socket)
  }

  removeSocket(socket, options) {
    const key = this.getName(options)
    for (const registry of [this.sockets, this.freeSockets]) {
      const group = registry[key]
      if (!group) continue
      const index = group.indexOf(socket)
      if (index >= 0) group.splice(index, 1)
      if (!group.length) delete registry[key]
    }
    this.#updateCount()
  }

  keepSocketAlive(socket) {
    socket.setKeepAlive(true, this.keepAliveMsecs)
    socket.unref()
    let timeout = this.options.timeout ?? 0
    const hint = /^timeout=(\d+)/.exec(socket._httpMessage?.res?.headers?.['keep-alive'] ?? '')
    let reusable = true
    if (hint) {
      const expires = Number(hint[1]) * 1000 - this.agentKeepAliveTimeoutBuffer
      if (expires <= 0) reusable = false
      else timeout = Math.min(timeout, expires)
    }
    if (socket.timeout !== timeout) socket.setTimeout(timeout)
    return reusable
  }

  reuseSocket(socket, request) {
    request.reusedSocket = true
    socket.ref()
  }

  addRequest(request, options, port, localAddress) {
    if (typeof options === 'string') options = { host: options, port, localAddress }
    // 只有本代理自己的请求才走宿主传输。其它代理交来的 ClientRequest 也通过 onSocket 接收套接字。
    const external = typeof request._dispatch !== 'function' || request.agent !== this
    if (external) {
      options = { ...options, ...this.options }
      options.path = options.socketPath || null
      if (!options.servername && options.servername !== '') {
        const host = request.getHeader('host')
        if (host && typeof host !== 'string') invalidArgumentType('options.headers.host', 'of type string', host)
        let name = options.host
        if (host && host.startsWith('[')) name = host.includes(']') ? host.slice(1, host.indexOf(']')) : host
        else if (host) name = host.split(':', 1)[0]
        options.servername = isIP(name) ? '' : name
      }
    }
    const item = { key: this.getName(options), request, options, external }
    this.#queue.push(item)
    const pending = this.requests[item.key] ??= []
    pending.push(request)
    this.#drain()
  }

  #drain() {
    for (const item of [...this.#queue]) {
      if (this.#active.size >= this.maxTotalSockets) return
      const active = [...this.#active].filter(other => other.key === item.key).length
      if (active >= this.maxSockets) continue
      // 同步 onSocket 回调可再次 addRequest，内层调度可能已取走当前项。
      const index = this.#queue.indexOf(item)
      if (index === -1) continue
      this.#queue.splice(index, 1)
      const pending = this.requests[item.key]
      pending.shift()
      if (!pending.length) delete this.requests[item.key]
      if (item.request.destroyed) continue
      this.#active.add(item)
      this.#updateCount()
      const release = (defer = false) => {
        this.#active.delete(item)
        this.#updateCount()
        if (defer) queueMicrotask(() => this.#drain())
        else this.#drain()
      }
      if (item.external) {
        try {
          this.createSocket(item.request, item.options, (error, socket) => {
            if (error) {
              release(true)
              item.request.onSocket(undefined, error)
              return
            }
            item.socket = socket
            this.#updateCount()
            socket.once('close', () => release())
            item.request.onSocket(socket)
            const timeout = item.request.timeout
            if (timeout !== undefined && timeout !== (this.options.timeout ?? 0)) socket.setTimeout(timeout)
          })
        } catch (error) {
          this.#active.delete(item)
          this.#updateCount()
          throw error
        }
      } else item.request._dispatch().finally(release)
    }
  }

  destroy() {
    if (sessionIds.has(this)) sessionIds.set(this, nextSessionId++)
    for (const item of [...this.#queue.splice(0), ...this.#active]) item.request.destroy?.()
    for (const key of Object.keys(this.requests)) delete this.requests[key]
    for (const registry of [this.sockets, this.freeSockets]) {
      for (const group of Object.values(registry)) for (const socket of [...group]) socket.destroy()
    }
  }
}

const individualPolicy = Symbol('individualPolicy')
const privateSockets = new WeakSet()
let nextPolicy = 1

class SecureAgent extends Agent {
  constructor(options) {
    super(options)
    this.protocol = 'https:'
    this.defaultPort = 443
    this.maxCachedSessions = options?.maxCachedSessions === undefined ? 100 : options.maxCachedSessions
    sessionIds.set(this, nextSessionId++)
  }

  createConnection(...args) {
    const supplied = args.slice(0, 3).find(value => value !== null && typeof value === 'object')
    const options = { ...supplied }
    if (typeof args[0] === 'number') options.port = args[0]
    if (typeof args[1] === 'string') options.host = args[1]
    const socket = super.createConnection(options)
    if (options[individualPolicy] && socket) privateSockets.add(socket)
    return socket
  }

  addRequest(request, options, port, localAddress) {
    // 请求级校验器不能复用其他请求已验证的连接。系统证书策略仍由原传输层执行。
    const check = options?.checkServerIdentity
    if (check !== undefined && check !== checkServerIdentity && this.options.checkServerIdentity === undefined) {
      options = { ...options, [individualPolicy]: nextPolicy++ }
      if (request.socket) privateSockets.add(request.socket)
      else request.once('socket', socket => privateSockets.add(socket))
    }
    super.addRequest(request, options, port, localAddress)
  }

  keepSocketAlive(socket) {
    return !privateSockets.has(socket) && super.keepSocketAlive(socket)
  }

  getName(options = {}) {
    const name = securePoolName(super.getName(options), options)
    return options[individualPolicy] ? name + ':' + options[individualPolicy] : name
  }
}
constructorNames({ Agent })
constructorNames({ Agent: SecureAgent })
enumerableMethods(Agent, ['createConnection', 'getName', 'addRequest', 'createSocket', 'removeSocket',
  'keepSocketAlive', 'reuseSocket', 'destroy'])
enumerableMethods(SecureAgent, ['createConnection', 'addRequest', 'keepSocketAlive', 'getName'])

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
  const requested = options.protocol || url.protocol
  if (requested !== protocol) {
    throw Object.assign(new TypeError('Protocol "' + requested + '" not supported. Expected "' + protocol + '"'), {
      code: 'ERR_INVALID_PROTOCOL',
    })
  }
  if (url.protocol !== protocol) url.protocol = protocol
  if (options.hostname || options.host) url.hostname = options.hostname ?? options.host
  if (options.port !== undefined) url.port = options.port
  if (options.path) {
    const query = options.path.indexOf('?')
    url.pathname = query < 0 ? options.path : options.path.slice(0, query)
    url.search = query < 0 ? '' : options.path.slice(query)
  }
  return { url, options }
}

export function httpClient(protocol, hostRequest) {
  const Type = protocol === 'https:' ? SecureAgent : Agent
  const globalAgent = new Type({ keepAlive: true })
  const fetch = createFetch(hostRequest)
  class ClientRequest extends OutgoingMessage {
    #controller = new AbortController()
    #chunks = []
    #upload
    #writer
    #timeout
    #timeoutMillis = 0
    #url
    #tls
    #path
    #started = false
    #connecting = false
    #resume
    #options = {}
    #pool
    #transferred = false
    #socketError = failure => this.destroy(failure)
    #socketClosed

    constructor(input, options, callback) {
      super({ autoDestroy: false })
      if (typeof options === 'function') {
        callback = options
        options = undefined
      }
      const parsed = parseOptions(protocol, input, options)
      options = parsed.options
      const url = this.#url = parsed.url
      if (options.method != null && typeof options.method !== 'string') {
        throw Object.assign(new TypeError('Expected a request method'), { code: 'ERR_INVALID_ARG_TYPE' })
      }
      validateHeaderName(options.method || 'GET', 'Method')
      this.method = (options.method || 'GET').toUpperCase()
      if (options.joinDuplicateHeaders !== undefined && typeof options.joinDuplicateHeaders !== 'boolean') {
        throw Object.assign(new TypeError('Expected joinDuplicateHeaders to be a boolean'), { code: 'ERR_INVALID_ARG_TYPE' })
      }
      this.joinDuplicateHeaders = options.joinDuplicateHeaders
      this.maxHeaderSize = httpInteger('maxHeaderSize', options.maxHeaderSize)
      const path = url.pathname + url.search
      this.path = this.method === 'CONNECT' ? (options.path || path.slice(1) || '/') : path
      this.host = url.hostname
      this.protocol = protocol
      this.aborted = false
      this.upgradeOrConnect = false
      this.reusedSocket = false
      const direct = options.agent == null && typeof options.createConnection === 'function'
      this.agent = options.agent === false ? new Type() : direct ? options.agent : options.agent ?? api.globalAgent
      if (this.agent && this.agent.protocol !== protocol) throw new TypeError('Incorrect agent protocol')
      if (protocol === 'https:') {
        this.#pool = { ...this.agent?.options, ...options }
        this.#tls = tlsPolicy(this.#pool)
      }
      for (const [name, value] of Object.entries(options.headers ?? {})) this.setHeader(name, value)
      if (direct || this.agent.createConnection !== Type.prototype.createConnection ||
          this.agent.createSocket !== Agent.prototype.createSocket) {
        this.#connecting = true
        const connection = {
          ...options, host: this.host, port: Number(url.port || this.agent?.defaultPort || api.globalAgent.defaultPort),
          path: direct ? undefined : null,
        }
        let received = false
        const attach = (error, peer) => {
          if (received) return
          received = true
          if (error && direct) {
            queueMicrotask(() => {
              clearTimeout(this.#timeout)
              this.#chunks = []
              this.#resume = undefined
              this.emit('error', error)
            })
          } else this.onSocket(peer, error)
        }
        try {
          if (direct) {
            const peer = options.createConnection(connection, attach)
            if (peer) attach(null, peer)
          } else this.agent.createSocket(this, connection, attach)
        } catch (error) {
          attach(error)
        }
      }
      if (callback) this.once('response', callback)
      if (options.timeout) this.setTimeout(options.timeout)
      if (options.signal) {
        const abort = () => this.destroy(Object.assign(new Error('The operation was aborted'), { code: 'ABORT_ERR', name: 'AbortError' }))
        if (options.signal.aborted) queueMicrotask(abort)
        else options.signal.addEventListener('abort', abort, { once: true })
        this.once('close', () => options.signal.removeEventListener('abort', abort))
      }
    }

    get path() {
      return this.#path
    }
    set path(value) {
      if (/[^\x21-\xff]/.test(value)) {
        throw Object.assign(new TypeError('Invalid request path'), { code: 'ERR_UNESCAPED_CHARACTERS' })
      }
      this.#path = String(value)
      const query = this.#path.indexOf('?')
      this.#url.pathname = query < 0 ? this.#path : this.#path.slice(0, query)
      this.#url.search = query < 0 ? '' : this.#path.slice(query)
    }
    onSocket(socket, error) {
      if (error) {
        queueMicrotask(() => this.destroy(error))
        return
      }
      this.socket = socket
      this.#socketClosed = () => socket.off('error', this.#socketError)
      socket.once('error', this.#socketError)
      socket.once('close', this.#socketClosed)
      queueMicrotask(() => {
        if (this.destroyed) return socket.destroy()
        if (this.#options.noDelay != null) socket.setNoDelay(this.#options.noDelay)
        if (this.#options.keepAlive != null) socket.setKeepAlive(this.#options.keepAlive, this.#options.initialDelay)
        this.emit('socket', socket)
        this.#connecting = false
        const resume = this.#resume
        this.#resume = undefined
        if (!this.destroyed) resume?.()
      })
    }
    setNoDelay(value) {
      if (value === undefined) value = true
      this.#options.noDelay = !!value
      this.socket?.setNoDelay(value)
    }
    setSocketKeepAlive(value, initialDelay) {
      if (initialDelay === undefined) initialDelay = 0
      this.#options.keepAlive = !!value
      this.#options.initialDelay = initialDelay
      this.socket?.setKeepAlive(value, initialDelay)
    }
    _implicitHeader() {
      this._markHeadersSent()
      if (this.method === 'GET' || this.method === 'HEAD') this.#dispatch()
      else if (!this.#started) this.#startUpload()
    }

    #startUpload() {
      if (this.#upload) return
      this.#upload = new TransformStream()
      this.#writer = this.#upload.writable.getWriter()
      this.#dispatch()
    }

    setTimeout(delay, listener) {
      this.#timeoutMillis = delay
      this.#activity()
      if (listener) this.once('timeout', listener)
      return this
    }

    #activity() {
      clearTimeout(this.#timeout)
      if (this.#timeoutMillis && !this.destroyed) {
        this.#timeout = setTimeout(() => {
          this.emit('timeout')
          this.res?.emit('timeout')
        }, this.#timeoutMillis)
      }
    }

    clearTimeout(callback) {
      this.setTimeout(0, callback)
    }

    abort() {
      if (this.aborted) return
      this.aborted = true
      queueMicrotask(() => this.emit('abort'))
      this.destroy()
    }

    destroy(error) {
      clearTimeout(this.#timeout)
      return super.destroy(error)
    }

    _destroy(error, done) {
      this.#resume = undefined
      this.#controller.abort()
      this.#writer?.abort(error).catch(() => {})
      if (!this.#transferred) this.socket?.destroy()
      if (this.res && !this.res.complete && !this.res.destroyed) {
        this.res.destroy(Object.assign(new Error('aborted'), { code: 'ECONNRESET' }))
      }
      done(error)
    }

    _write(chunk, encoding, done) {
      this._markHeadersSent()
      if (this.#writer || (!this.finished && this.method !== 'GET' && this.method !== 'HEAD')) {
        this.#startUpload()
        this.#writer.write(Buffer.from(chunk)).then(() => {
          this.#activity()
          done()
        }, done)
        return
      }
      this.#chunks.push(Buffer.from(chunk))
      done()
    }

    #dispatch(done) {
      // createConnection 可以稍后才通过回调交付套接字，此时不能走默认 fetch 或提前发出 finish。
      if (this.#connecting) {
        this.#resume = () => this.#dispatch(done)
        return
      }
      if (!this.#started) {
        this.#started = true
        this._markHeadersSent()
        if (this.agent) this.agent.addRequest(this, { ...this.#pool, host: this.host, port: this.#url.port || this.agent.defaultPort })
        else this._dispatch()
      }
      done?.()
    }
    _final(done) {
      if (this.#writer) this.#writer.close().then(() => done(), done)
      else this.#dispatch(done)
    }

    async #send() {
      const body = this.#upload?.readable ?? (this.#chunks.length ? Buffer.concat(this.#chunks) : null)
      if (this.socket) {
        return exchangeHttp(hostRequest, this, this.#url, body, this.#tls, () => this.#activity(), this.#controller.signal)
      }
      if (this._trailers.length) {
        throw Object.assign(new Error('Request trailers require an explicit socket'), { code: 'ERR_HTTP_TRAILER_INVALID' })
      }
      const agent = sessionIds.get(this.agent)
      const policy = agent ? { ...this.#tls, agent, maxCachedSessions: this.agent.maxCachedSessions } : this.#tls
      const result = await fetch(this.#url, {
        method: this.method,
        headers: this.getHeaders(),
        body,
        duplex: 'half',
        signal: this.#controller.signal,
        [proxyOption]: this.agent?.options?.proxyEnv,
        [transportOptions]: policy,
        [socketOptions]: this.#options,
      })
      const response = new IncomingMessage(null)
      const fields = result[httpFields]
      response.rawHeaders = fields.headers
      addHttpFields(response.rawHeaders, response.headers, this.joinDuplicateHeaders)
      response.httpVersion = fields.version
      ;[response.httpVersionMajor, response.httpVersionMinor] = fields.version.split('.').map(Number)
      if (response.rawHeaders.reduce((size, item) => size + Buffer.byteLength(item), 0) > (this.maxHeaderSize || maxHeaders)) {
        throw Object.assign(new Error('Response headers too large'), { code: 'HPE_HEADER_OVERFLOW' })
      }
      response.statusCode = result.status
      response.statusMessage = result.statusText
      const reader = result.body?.getReader()
      // 由 Readable 的需求驱动下一次读取，避免慢消费者让宿主提前读完整个响应。
      response._read = () => {
        const next = reader ? reader.read() : Promise.resolve({ done: true })
        next.then(({ done, value }) => {
          if (response.destroyed) return
          this.#activity()
          if (!done) {
            response.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
            return
          }
          response.rawTrailers = fields.trailers
          addHttpFields(response.rawTrailers, response.trailers, this.joinDuplicateHeaders)
          response.complete = true
          response.push(null)
        }).catch(error => {
          if (!response.destroyed) {
            response.destroy(Object.assign(new Error('aborted', { cause: error }), { code: 'ECONNRESET' }))
          }
        })
      }
      return { response }
    }

    async _dispatch() {
      try {
        const { response, head, event } = await this.#send()
        if (this.destroyed) {
          response.destroy()
          return
        }
        if (response.upgrade) {
          this.res = response
          const socket = response.socket
          if (!this.listenerCount(event)) {
            if (socket.destroyed) this.destroy()
            else {
              socket.once('close', () => this.destroy())
              socket.destroy()
            }
            return
          }
          this.upgradeOrConnect = true
          socket.emit('agentRemove')
          if (!socket.destroyed) {
            socket.off('close', this.#socketClosed)
            socket.off('error', this.#socketError)
          }
          socket._httpMessage = null
          // 移除代理时，监听器可能抛错、取消请求或移除接收方。真正交付之前仍由请求负责关闭。
          if (this.destroyed || socket.destroyed || !this.listenerCount(event)) {
            this.destroy()
            return
          }
          this.#transferred = true
          this.emit(event, response, socket, head)
          this.destroy()
          return
        }
        response.req = this
        this.res = response
        this.#activity()
        const closed = new Promise(resolve => response.once('close', () => {
          this.destroy()
          resolve()
        }))
        if (!this.emit('response', response)) response.resume()
        else response.read(0)
        // Agent 只有在消息结束或关闭后才可分配下一个请求。
        await closed
      } catch (error) {
        if (!this.destroyed) this.destroy(error)
      } finally {
        clearTimeout(this.#timeout)
        this.#chunks = []
      }
    }
  }
  constructorNames({ ClientRequest })
  enumerableMethods(ClientRequest, ['path', 'abort', 'destroy', 'onSocket', 'setTimeout', 'setNoDelay',
    'setSocketKeepAlive', 'clearTimeout'])
  function request(input, options, callback) {
    return new ClientRequest(input, options, callback)
  }
  function get(input, options, callback) {
    return request(input, options, callback).end()
  }
  const api = { Agent: Type, ClientRequest, globalAgent, request: protocol === 'https:' ? (...args) => request(...args) : request, get }
  return api
}
