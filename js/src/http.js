import EventEmitter from './events'
import { inspect } from 'node-inspect-extracted'
import { sessionBuiltin } from './bindings'
import { beginTiming } from './diagnostics'
import { addAbortListener } from './event-target'
import { enumerableMethods } from './server'
import { constructorNames } from './properties'
import {
  IncomingMessage, OutgoingMessage, addHttpFields, checkHeaderCount, httpInteger, maxHeaders, validateHeaderName,
} from './http-server'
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
let acquireAgentSocket

// 仅接收仍未交付、未传输数据的自定义连接。宿主端口不能同步探测内核待读字节，
// 已提交宿主 I/O 的连接交由原传输层管理，不能凭 JS 队列为空将其交给另一请求。
function unusedSocket(socket) {
  return socket.pending === true && !socket.pendingConnection && !socket.peer &&
    socket.readable && socket.writable && !socket.destroyed && !socket.errored &&
    !socket.readableEnded && !socket.writableEnded &&
    socket.bytesRead === 0 && socket.bytesWritten === 0 &&
    socket.readableLength === 0 && socket.writableLength === 0
}

// 默认请求由宿主 HTTP 客户端建连，显式套接字额外校验目标与证书策略。
class Agent extends EventEmitter {
  static defaultMaxSockets = Infinity
  #active = new Set()
  #queue = []
  #tracked = new WeakMap()

  static {
    // createSocket 仍表示创建新连接。只有请求分配入口才查找未交付的连接。
    acquireAgentSocket = (agent, request, options, callback) => {
      if (#tracked in agent && agent.keepAlive) {
        const socket = agent.#takeSocket(request, options)
        if (socket) return callback(null, socket)
      }
      agent.createSocket(request, options, callback)
    }
  }

  constructor(options) {
    super()
    this.options = { __proto__: null, ...options }
    options = this.options
    if (options.noDelay === undefined) options.noDelay = true
    options.path = null
    this.defaultPort = options.defaultPort || 80
    this.protocol = options.protocol || 'http:'
    this.keepAlive = options.keepAlive || false
    this.keepAliveMsecs = options.keepAliveMsecs || 1000
    const buffer = options.agentKeepAliveTimeoutBuffer
    this.agentKeepAliveTimeoutBuffer = Number.isFinite(buffer) && buffer >= 0 ? buffer : 1000
    this.sockets = Object.create(null)
    this.freeSockets = Object.create(null)
    this.requests = Object.create(null)
    this.totalSocketCount = 0
    this.maxSockets = options.maxSockets || Agent.defaultMaxSockets
    this.maxFreeSockets = options.maxFreeSockets || 256
    this.scheduling = options.scheduling || 'lifo'
    if (this.scheduling !== 'fifo' && this.scheduling !== 'lifo') {
      throw Object.assign(new TypeError("The argument 'scheduling' must be one of: 'fifo', 'lifo'. Received " +
        inspect(this.scheduling)), { code: 'ERR_INVALID_ARG_VALUE' })
    }
    // 每个来源的上限为 0 时使用默认值，总连接数则必须显式大于等于 1。
    const { maxTotalSockets = Infinity } = options
    if (typeof maxTotalSockets !== 'number') invalidArgumentType('maxTotalSockets', 'of type number', maxTotalSockets)
    if (!(maxTotalSockets >= 1)) {
      throw Object.assign(new RangeError('The value of "maxTotalSockets" is out of range. It must be >= 1. Received ' +
        maxTotalSockets), { code: 'ERR_OUT_OF_RANGE' })
    }
    this.maxTotalSockets = maxTotalSockets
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
    for (const group of Object.values(this.freeSockets)) for (const socket of group) active.add(socket)
    this.totalSocketCount = active.size
  }

  #takeSocket(request, options) {
    if (!Object.keys(this.freeSockets).length) return
    const settings = { ...options, ...this.options }
    const key = this.getName(settings)
    const group = this.freeSockets[key]
    while (group?.length) {
      const socket = this.scheduling === 'fifo' ? group.shift() : group.pop()
      if (!group.length) delete this.freeSockets[key]
      const record = this.#tracked.get(socket)
      if (!record?.idle || record.key !== key) continue
      record.stop()
      if (!unusedSocket(socket) || record.provider !== this.createConnection || record.factory !== this.createSocket ||
          record.host !== options.host || record.port !== options.port ||
          record.servername !== settings.servername || record.validator !== settings.checkServerIdentity) {
        socket.destroy()
        continue
      }
      record.request = request
      this.reuseSocket(socket, request)
      const active = this.sockets[key] ??= []
      active.push(socket)
      this.#updateCount()
      return socket
    }
    if (group) this.#updateCount()
  }

  #returnSocket(socket, settings) {
    const record = this.#tracked.get(socket)
    if (!record || record.idle) return
    const { key, request } = record
    const idle = this.freeSockets[key]?.length ?? 0
    const active = this.sockets[key]
    const index = active?.indexOf(socket) ?? -1
    if (index < 0 || !this.keepAlive || !request?.shouldKeepAlive || !request.destroyed || request.socket ||
        socket._httpMessage !== request || !unusedSocket(socket) || privateSockets.has(socket) ||
        (this.protocol === 'https:') !== !!socket.encrypted ||
        (settings.checkServerIdentity && settings.checkServerIdentity !== checkServerIdentity &&
          settings.checkServerIdentity !== this.options.checkServerIdentity) ||
        this.totalSocketCount > this.maxTotalSockets || idle + active.length > this.maxSockets ||
        idle >= this.maxFreeSockets || !this.keepSocketAlive(socket)) {
      process.nextTick(() => socket.destroy())
    } else {
      active.splice(index, 1)
      if (!active.length) delete this.sockets[key]
      socket._httpMessage = null
      record.request = null
      record.idle = true
      const pool = this.freeSockets[key] ??= []
      pool.push(socket)
      for (const name of ['error', 'readable', 'end', 'timeout']) socket.once(name, record.discard)
    }
    this.emit('free', socket, settings)
  }

  createConnection(...args) {
    const protocol = this.protocol === 'https:' ? 'tls' : 'net'
    return sessionBuiltin('node:' + protocol).connect(...args)
  }

  createSocket(request, options, callback) {
    const settings = { ...options, ...this.options }
    const key = this.getName(settings)
    const provider = this.createConnection
    let completed = false
    const created = (error, socket) => {
      if (completed) return
      completed = true
      if (error) return callback(error)
      const group = this.sockets[key] ??= []
      group.push(socket)
      this.#updateCount()
      const free = () => this.#returnSocket(socket, settings)
      const record = {
        key, request, provider, factory: this.createSocket, host: options.host, port: options.port,
        servername: settings.servername, validator: settings.checkServerIdentity,
        idle: false,
        discard: () => socket.destroy(),
        stop() {
          if (!this.idle) return
          this.idle = false
          for (const name of ['error', 'readable', 'end', 'timeout']) socket.off(name, this.discard)
        },
      }
      this.#tracked.set(socket, record)
      const release = () => {
        record.stop()
        this.#tracked.delete(socket)
        socket.off('free', free)
        socket.off('close', release)
        socket.off('agentRemove', release)
        this.removeSocket(socket, settings)
      }
      socket.on('free', free)
      socket.once('close', release)
      socket.once('agentRemove', release)
      callback(null, socket)
    }
    const socket = provider.call(this, settings, created)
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
          acquireAgentSocket(this, item.request, item.options, (error, socket) => {
            if (error) {
              release(true)
              item.request.onSocket(undefined, error)
              return
            }
            item.socket = socket
            this.#updateCount()
            const complete = () => {
              socket.off('free', complete)
              socket.off('close', complete)
              socket.off('agentRemove', complete)
              release()
            }
            socket.once('free', complete)
            socket.once('close', complete)
            socket.once('agentRemove', complete)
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
    options = { __proto__: null, ...options }
    options.defaultPort ??= 443
    options.protocol ??= 'https:'
    super(options)
    this.maxCachedSessions = options.maxCachedSessions === undefined ? 100 : options.maxCachedSessions
    sessionIds.set(this, nextSessionId++)
  }

  createConnection(...args) {
    const supplied = args.slice(0, 3).find(value => value !== null && typeof value === 'object')
    const options = { ...supplied }
    if (typeof args[0] === 'number') options.port = args[0]
    if (typeof args[1] === 'string') options.host = args[1]
    // 协议名可由调用方配置，HTTPS Agent 的实际传输始终使用 TLS。
    const socket = sessionBuiltin('node:tls').connect(options)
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

function hostname(value, name) {
  if (value != null && typeof value !== 'string') {
    invalidArgumentType('options.' + name, 'of type string or one of undefined or null', value)
  }
  return value
}

function parseOptions(protocol, input, options) {
  let url
  if (typeof input === 'string' || input instanceof URL) {
    url = new URL(input)
    options = { hostname: url.hostname.replace(/^\[|\]$/g, ''), ...options }
  } else {
    options = { ...input, ...options }
  }
  const requested = options.protocol || url?.protocol || protocol
  if (requested !== protocol) {
    throw Object.assign(new TypeError('Protocol "' + requested + '" not supported. Expected "' + protocol + '"'), {
      code: 'ERR_INVALID_PROTOCOL',
    })
  }
  // 对象参数保留主机名的原始拼写，方括号只用于地址和 Host 报头。授权仍按解析后的目标 URL 校验。
  const host = hostname(options.hostname, 'hostname') || hostname(options.host, 'host') || 'localhost'
  const authority = !host.startsWith('[') && host.split(':').length > 2 ? '[' + host + ']' : host
  if (!url) url = new URL(protocol + '//' + authority)
  else {
    if (url.protocol !== protocol) url.protocol = protocol
    url.hostname = authority
  }
  if (options.path) {
    const query = options.path.indexOf('?')
    url.pathname = query < 0 ? options.path : options.path.slice(0, query)
    url.search = query < 0 ? '' : options.path.slice(query)
  }
  return { url, options, host, authority }
}

// 两个模块共用 ClientRequest 和生命周期，仅入口选择默认协议、代理及 TLS 策略。
export function httpClients(hostRequest, secureServer) {
  const secureOrigin = Symbol('https')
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
    #pendingClose
    #reportedError = false
    #connectionClosed = false
    #socketError
    #socketClosed

    constructor(input, options, callback, origin = undefined) {
      super({ autoDestroy: false })
      const secure = origin === secureOrigin
      const protocol = secure ? 'https:' : 'http:'
      const Type = secure ? SecureAgent : Agent
      const api = secure ? https : http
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
      this.useChunkedEncodingByDefault = !['GET', 'HEAD', 'DELETE', 'OPTIONS', 'TRACE', 'CONNECT'].includes(this.method)
      this.maxHeadersCount = null
      if (options.joinDuplicateHeaders !== undefined && typeof options.joinDuplicateHeaders !== 'boolean') {
        throw Object.assign(new TypeError('Expected joinDuplicateHeaders to be a boolean'), { code: 'ERR_INVALID_ARG_TYPE' })
      }
      this.joinDuplicateHeaders = options.joinDuplicateHeaders
      this.maxHeaderSize = httpInteger('maxHeaderSize', options.maxHeaderSize)
      const path = url.pathname + url.search
      this.path = this.method === 'CONNECT' ? (options.path || path.slice(1) || '/') : path
      this.host = parsed.host
      this.protocol = protocol
      this.aborted = false
      this.upgradeOrConnect = false
      this.reusedSocket = false
      const direct = options.agent == null && typeof options.createConnection === 'function'
      this.agent = options.agent === false ? new Type() : direct ? options.agent : options.agent ?? api.globalAgent
      this.shouldKeepAlive = !!this.agent && (this.agent.keepAlive || Number.isFinite(this.agent.maxSockets))
      if (this.agent && this.agent.protocol !== protocol) throw new TypeError('Incorrect agent protocol')
      if (secure) {
        this.#pool = { ...this.agent?.options, ...options }
        this.#tls = tlsPolicy(this.#pool)
      }
      for (const [name, value] of Object.entries(options.headers ?? {})) this.setHeader(name, value)
      const defaultPort = options.defaultPort || this.agent?.defaultPort
      const port = (options.port === undefined ? url.port : options.port) || defaultPort || 80
      const setHost = options.setHost === undefined ? options.setDefaultHeaders !== false : !!options.setHost
      if (setHost && !this.getHeader('host') && !Array.isArray(options.headers)) {
        this.setHeader('Host', parsed.authority + (Number(port) === defaultPort ? '' : ':' + port))
      }
      url.port = port
      this.#connecting = direct || this.agent.createConnection !== Type.prototype.createConnection ||
        this.agent.createSocket !== Agent.prototype.createSocket
      const signal = options.signal
      if (signal) {
        const abort = () => this.destroy(Object.assign(new Error('The operation was aborted', { cause: signal.reason }), {
          code: 'ABORT_ERR', name: 'AbortError',
        }))
        if (signal.aborted === true) abort()
        else {
          const registration = addAbortListener(signal, abort)
          this.once('close', registration[Symbol.dispose])
        }
      }
      if (this.#connecting) {
        const connection = {
          ...options, host: this.host, port: Number(port),
          path: direct ? undefined : null,
        }
        // 取消由请求独占处理。传给自定义连接器会让套接字重复响应同一个信号。
        delete connection.signal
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
          } else acquireAgentSocket(this.agent, this, connection, attach)
        } catch (error) {
          attach(error)
        }
      }
      if (callback) this.once('response', callback)
      if (options.timeout) this.setTimeout(options.timeout)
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
      // 错误监听须立即就绪，但请求只在下一轮确认未取消后才公开套接字。
      if (!this.#started) this.#connecting = true
      if (socket && !error) {
        socket._httpMessage = this
        this.#socketError = failure => {
          // 读取端因截断销毁响应时不向请求再次递交同一个错误。
          if (this.res?.aborted && !this.#pendingClose) return
          this.#reportedError = true
          this.emit('error', failure)
          socket.destroy()
        }
        socket.once('error', this.#socketError)
      }
      process.nextTick(() => {
        if (error || this.destroyed) {
          if (!this.destroyed) this.destroy(error)
          const reason = error || this.#pendingClose?.error
          if (!socket) return this.#finishClose(reason)
          if (!error && this.agent && !socket.destroyed) {
            if (!socket.emit('free')) socket.destroy()
            socket.off('error', this.#socketError)
            return this.#finishClose(reason)
          }
          const close = () => {
            if (this.#socketError) socket.off('error', this.#socketError)
            this.#finishClose(reason)
          }
          if (socket.closed) return close()
          socket.once('close', close)
          if (error) socket.once('error', failure => this.#finishClose(failure))
          socket.destroy(reason)
          return
        }
        this.socket = socket
        this.#socketClosed = () => {
          this.#connectionClosed = true
          socket.off('error', this.#socketError)
          if (!this.#started && !this.destroyed) this.destroy()
          this.#finishClose()
        }
        socket.once('close', this.#socketClosed)
        this.#connecting = false
        if (this.#options.noDelay != null) socket.setNoDelay(this.#options.noDelay)
        if (this.#options.keepAlive != null) socket.setKeepAlive(this.#options.keepAlive, this.#options.initialDelay)
        this.emit('socket', socket)
        const resume = this.#resume
        this.#resume = undefined
        if (!this.destroyed) resume?.()
      })
    }
    #finishClose(error) {
      const pending = this.#pendingClose
      if (!pending) return
      this.#pendingClose = undefined
      // 未交付的连接被 abort 取消时只发 close。连接已交付后失去响应仍是 ECONNRESET。
      if (!this.#reportedError) {
        const failure = error || pending.error
        if (failure) this.emit('error', failure)
        else if (!this.res && (!this.aborted || this.socket)) {
          this.emit('error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))
        }
      }
      if (this.res && !this.res.complete && !this.res.destroyed) {
        this.res.destroy(Object.assign(new Error('aborted', { cause: pending.error ?? undefined }), { code: 'ECONNRESET' }))
      }
      pending.done()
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
      process.nextTick(() => this.emit('abort'))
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
      if (this.#connecting || this.socket && this.#socketClosed && !this.res?.upgrade) {
        // 连接可能晚于取消交付。已交付且仍归 HTTP 所有的连接先关闭套接字，再完成请求和未读完的响应。
        this.#pendingClose = { error, done }
        if (this.#connectionClosed) this.#finishClose()
        else this.socket?.destroy(error)
        return
      }
      if (!this.#transferred) this.socket?.destroy()
      if (this.res && !this.res.complete && !this.res.destroyed) {
        this.res.destroy(Object.assign(new Error('aborted'), { code: 'ECONNRESET' }))
      }
      done(error)
    }

    _write(chunk, encoding, done) {
      this._markHeadersSent()
      if (this.#writer || (!this.finished && (this.useChunkedEncodingByDefault ||
          this.hasHeader('content-length') || this.hasHeader('transfer-encoding')))) {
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
      const headers = this.getHeaders()
      if (this.sendDate && !this.hasHeader('date')) headers.date = new Date().toUTCString()
      const result = await fetch(this.#url, {
        method: this.method,
        headers,
        body,
        duplex: 'half',
        signal: this.#controller.signal,
        [proxyOption]: this.agent?.options?.proxyEnv,
        [transportOptions]: policy,
        [socketOptions]: this.#options,
      })
      const response = new IncomingMessage(null)
      const fields = result[httpFields]
      try {
        checkHeaderCount(fields.headers, this.maxHeadersCount)
      } catch (error) {
        await result.body?.cancel(error).catch(() => {})
        throw error
      }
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
          checkHeaderCount(fields.trailers, this.maxHeadersCount)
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
        const endTiming = beginTiming('http', 'HttpClient')
        const req = endTiming && {
          method: this.method, url: this.protocol + '//' + this.#url.host + this.path, headers: this.getHeaders(),
        }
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
        endTiming?.({
          req, res: { statusCode: response.statusCode, statusMessage: response.statusMessage, headers: response.headers },
        })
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
        if (!this.destroyed) {
          // 对端在响应头到达前正常送出 EOF 时，连接本身无错误。只向请求报告响应丢失。
          if (!this.res && !this.#reportedError && error.code === 'ECONNRESET' && this.socket?.readableEnded) {
            this.#reportedError = true
            this.emit('error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))
            this.destroy()
          } else this.destroy(error)
        }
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
  constructorNames({ request, get })
  const http = { Agent, ClientRequest, globalAgent: new Agent({ keepAlive: true }), request, get }
  const https = {
    Agent: SecureAgent,
    globalAgent: new SecureAgent({ keepAlive: true }),
    ...secureServer,
    get: function get(input, options, callback) {
      return new ClientRequest(input, options, callback, secureOrigin).end()
    },
    request: function request(...args) {
      return new ClientRequest(args[0], args[1], args[2], secureOrigin)
    },
  }
  return { http, https }
}
