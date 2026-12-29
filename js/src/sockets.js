import EventEmitter from '@jspm/core/nodelibs/events'
import { Stream } from '@jspm/core/nodelibs/stream'
import { inspect } from 'node-inspect-extracted'
import { consumeSocket, createServerTypes, disposeListener, enumerableMethods, isPipeAddress } from './server'
import { isIP, isIPv4, isIPv6, BlockList, SocketAddress, checkSocketInteger, familyOptions } from './addresses'
import { checkServerIdentity, X509Certificate } from './certificates'
import { applyIdentity, convertALPNProtocols, setIdentity, tlsContext, tlsPolicy } from './tls-context'
import { ResourceReference } from './resources'
import { beginTiming } from './diagnostics'
import { addAbortListener } from './event-target'
import { connectionAttempts, connectionLookup } from './connection-attempts'
import { hostMethod } from './host-sync'
import { failure, invalidArgumentType } from './platform-operations'
import { terminalStats } from './non-terminal'

const destinations = new WeakMap()
// TLS 注册组编号来自公开的 ServerHello 或 ServerKeyExchange。位数按 Node 的接口取值。
const namedGroups = new Map([
  [23, ['prime256v1', 256]], [24, ['secp384r1', 384]], [25, ['secp521r1', 521]],
  [29, ['X25519', 253]], [30, ['X448', 448]],
])
const hybridGroups = new Map([[4587, 'SecP256r1MLKEM768'], [4588, 'X25519MLKEM768'], [4589, 'SecP384r1MLKEM1024']])

function policyDescription(policy) {
  if (!policy) return
  const { identity, ...settings } = policy
  return JSON.stringify({ ...settings, chain: identity?.chain })
}

export function matchesDestination(socket, url, policy) {
  const target = destinations.get(socket)
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return target?.host === host && target.port === Number(url.port || (policy ? 443 : 80)) &&
    target.policy === policyDescription(policy)
}

function optionsFor(args) {
  const callback = typeof args.at(-1) === 'function' ? args.pop() : undefined
  if (args[0] !== null && typeof args[0] === 'object') return [args[0], callback]
  const [port, host, options] = args
  if (isPipeAddress(port)) return [{ path: port }, callback]
  if (typeof host === 'object') return [{ ...host, port }, callback]
  return [{ ...options, port, host }, callback]
}

// 在提交宿主连接请求前同步拒绝错误参数。成功校验后仍须通过宿主的目标地址授权。
function validateConnection(options, host, port) {
  if (port === undefined) {
    throw Object.assign(new TypeError('The "options" or "port" or "path" argument must be specified'), { code: 'ERR_MISSING_ARGS' })
  }
  if (typeof host !== 'string') invalidArgumentType('options.host', 'of type string', host)
  if (host.includes('\0')) {
    throw failure(TypeError, 'ERR_INVALID_ARG_VALUE',
      "The property 'options.host' must be a string without null bytes. Received " + inspect(host))
  }
  if (options.localAddress && !isIP(options.localAddress)) {
    throw failure(TypeError, 'ERR_INVALID_IP_ADDRESS', 'Invalid IP address: ' + options.localAddress)
  }
  if (options.localPort && typeof options.localPort !== 'number') {
    invalidArgumentType('options.localPort', 'of type number', options.localPort)
  }
  if (typeof port !== 'number' && typeof port !== 'string') {
    invalidArgumentType('options.port', 'one of type number or string', port)
  }
  if (!String(port).trim() || !Number.isInteger(+port) || +port < 0 || +port > 65535) {
    const received = 'type ' + typeof port + ' (' + inspect(port) + ').'
    throw Object.assign(new RangeError('Port should be >= 0 and < 65536. Received ' + received), { code: 'ERR_SOCKET_BAD_PORT' })
  }
  if (options.autoSelectFamily != null && typeof options.autoSelectFamily !== 'boolean') {
    invalidArgumentType('options.autoSelectFamily', 'of type boolean', options.autoSelectFamily)
  }
  if (options.autoSelectFamilyAttemptTimeout != null) {
    checkSocketInteger('options.autoSelectFamilyAttemptTimeout', options.autoSelectFamilyAttemptTimeout, 0x7fffffff, 1)
  }
}

export function socketModules(request, system, channel = 'socket', pipes) {
  const call = (...args) => {
    if (pipes && (args[0] === 'pipeListen' || args[0] === 'pipeConnect' || typeof args[1] === 'object' && args[1])) {
      return pipes(...args)
    }
    return request(channel, args).promise
  }
  const close = (id, retained = false) => call('close', id, retained).catch(() => {})
  const familyDefaults = familyOptions()
  const offered = new WeakMap()
  const retained = new WeakSet()
  const notifications = new WeakMap()
  const announced = new WeakMap()
  const readers = new WeakMap()

  // 用当前会话的闭包提交操作，读写和超时处理不能派发到脚本自定义的同名方法。
  async function socketOperation(socket, method, ...args) {
    if (!socket.pendingConnection) throw new Error('Socket not connected')
    const peer = await socket.pendingConnection
    if (method === 'write' && request.volume && request.beforeFile) await request.beforeFile()
    if (method === 'write' && request.flushMemory) await request.flushMemory()
    if (socket.destroyed) throw new Error('Socket closed')
    return call(method, peer.id, ...args)
  }

  function touchSocket(socket) {
    clearTimeout(socket.idleTimer)
    if (socket.timeout) socket.idleTimer = setTimeout(() => socket.emit('timeout'), socket.timeout)
  }

  function socketOption(socket, key, value) {
    socket.options.set(key, value)
    if (socket.peer) socketOperation(socket, 'option', key, value).catch(error => socket.destroy(error))
    return socket
  }

  // onread 使用调用者的字节视图，宿主一次读出的块可能比视图更大。
  // 暂停时保留尚未交付的后缀，恢复后先消费该后缀，避免重复发起宿主读取。
  function readInto(socket, state) {
    if (state.reading || state.paused || state.ended || socket.destroyed || !socket.peer) return
    state.reading = true
    async function pump() {
      while (!socket.destroyed && !state.paused) {
        if (!state.chunk?.length) {
          const data = await socketOperation(socket, 'read')
          if (socket.destroyed) return
          touchSocket(socket)
          if (data === null) {
            state.ended = true
            socket.push(null)
            socket.read(0)
            return
          }
          state.chunk = Buffer.from(data, 'base64')
          if (state.paused || !state.chunk.length) continue
        }
        const buffer = typeof state.buffer === 'function' ? state.buffer() : state.buffer
        if (!(buffer instanceof Uint8Array) || !buffer.length) {
          invalidArgumentType('options.onread.buffer', 'a non-empty Uint8Array', buffer)
        }
        const length = Math.min(state.chunk.length, buffer.length)
        buffer.set(state.chunk.subarray(0, length))
        state.chunk = state.chunk.subarray(length)
        state.consumed += length
        if (state.callback.call(socket, length, buffer) === false) state.paused = true
      }
    }
    pump().catch(error => socket.destroy(error)).finally(() => {
      state.reading = false
      if (!state.paused) readInto(socket, state)
    })
  }

  function deliverTickets(socket, tickets) {
    for (let index = announced.get(socket) ?? 0; index < tickets.length; index++) {
      if (socket.destroyed) break
      socket.peer.tls.session = tickets[index]
      announced.set(socket, index + 1)
      if (socket.listenerCount('session')) socket.emit('session', socket.getSession())
    }
  }

  function sessionEvents(socket) {
    if (socket.destroyed || socket.server || !socket.peer?.tls?.session || notifications.has(socket)) return
    if (!socket.listenerCount('session')) return
    if (socket.getProtocol() === 'TLSv1.2') {
      notifications.set(socket, null)
      if (!socket.isSessionReused()) socket.emit('session', socket.getSession())
      return
    }
    // TLS 1.3 的票据在握手之后才到达。让系统读取记录，即使脚本正在等 session 才发送业务数据。
    const pending = socketOperation(socket, 'sessionTickets').then(tickets => deliverTickets(socket, tickets)).catch(error => {
      if (!socket.destroyed) socket.destroy(error)
    })
    notifications.set(socket, pending)
    socket.read(0)
  }

  let attachSocket
  class Socket extends Stream.Duplex {
    static {
      attachSocket = (socket, peer) => socket.#attach(peer)
    }
    #bound
    #opening
    #abort
    #resource = new ResourceReference('TCPSocketWrap')
    #read = 0
    #written = 0
    #writing = 0
    #reset = false
    constructor(options) {
      options ??= {}
      const { blockList, signal } = options
      if (blockList && !BlockList.isBlockList(blockList)) {
        invalidArgumentType('options.blockList', 'an net.BlockList', blockList)
      }
      if (signal && (typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function')) {
        invalidArgumentType('signal', 'an instance of AbortSignal', signal)
      }
      for (const name of ['objectMode', 'readableObjectMode', 'writableObjectMode']) {
        if (options[name]) {
          throw Object.assign(new TypeError("The property 'options." + name + "' is not supported. Received " +
            inspect(options[name])), { code: 'ERR_INVALID_ARG_VALUE' })
        }
      }
      const { highWaterMark, readableHighWaterMark, writableHighWaterMark, readable, writable, onread } = options
      super({
        allowHalfOpen: !!options.allowHalfOpen, autoDestroy: true, emitClose: false, readable, writable,
        highWaterMark, readableHighWaterMark, writableHighWaterMark, decodeStrings: false,
      })
      if (!options.encrypted && typeof onread?.callback === 'function' &&
          (onread.buffer instanceof Uint8Array || typeof onread.buffer === 'function')) {
        readers.set(this, { buffer: onread.buffer, callback: onread.callback, consumed: 0 })
      }
      this.connecting = false
      this.encrypted = false
      this.options = new Map()
      this.server = null
      if (options.handle != null) {
        this.#bound = consumeSocket(options.handle)
        this.#resource.start()
      }
      if (blockList) this.blockList = blockList
      if (signal) this.#abort = addAbortListener(signal, () => {
        const error = new Error('The operation was aborted', { cause: signal.reason })
        this.destroy(Object.assign(error, { name: 'AbortError', code: 'ABORT_ERR' }))
      })
    }

    connect(...args) {
      if (this.pendingConnection || this.destroyed) throw new Error('Socket already used')
      const [options, callback] = optionsFor(args)
      const host = options.host || 'localhost'
      const { port } = options
      if (options.path != null) {
        if (!pipes || this.encrypted || this.#bound) throw new Error('Unix sockets unsupported')
        if (typeof options.path !== 'string') invalidArgumentType('options.path', 'of type string', options.path)
      }
      if (this.encrypted && options.rejectUnauthorized === false) {
        throw new Error('TLS requires the authorized hostname and certificate verification')
      }
      const policy = this.encrypted ? tlsPolicy(options) : undefined
      if (options.path == null) validateConnection(options, host, port)
      const automatic = options.autoSelectFamily ?? familyDefaults.getDefaultAutoSelectFamily()
      const resolver = options.path == null && connectionLookup(options, host, port, automatic && !this.#bound)
      if (policy) {
        const session = options.session
        if (session) this.setSession(session)
        applyIdentity(this, policy)
        if (this.options.get('trace')) policy.trace = true
      }
      destinations.set(this, { host: host.toLowerCase(), port: Number(port), policy: policyDescription(policy) })
      const servername = options.servername ?? this.servername
      if (callback) this.once(this.encrypted ? 'secureConnect' : 'connect', callback)
      this.connecting = true
      if (options.noDelay !== undefined) this.setNoDelay(options.noDelay)
      if (options.keepAlive !== undefined) this.setKeepAlive(options.keepAlive)
      const timeout = Math.max(10, options.autoSelectFamilyAttemptTimeout ?? familyDefaults.getDefaultAutoSelectFamilyAttemptTimeout())
      const connect = candidates => {
        if (this.destroyed) throw Object.assign(new Error('Socket closed'), { code: 'ERR_SOCKET_CLOSED' })
        if (options.path != null) return call('pipeConnect', options.path)
        const { family, all } = resolver
        if (policy && offered.has(this)) {
          policy.session = offered.get(this)
          offered.delete(this)
        }
        const attempts = connectionAttempts(this, host, Number(port), !candidates && !isIP(host))
        const parameters = this.#bound ? ['connectBound', this.#bound.id, host, Number(port), family]
          : ['connect', host, Number(port), this.encrypted ? 'TLS' : 'TCP', family, all ? timeout : 0, policy, servername]
        if (candidates) parameters.push(candidates.addresses)
        if (candidates?.families) parameters.push(candidates.families)
        this.#opening = request(channel, parameters, undefined, attempts.progress)
        return this.#opening.promise.catch(attempts.reject)
      }
      // 原生连接发起后到实际握手前仍能同步调用 setSession。
      const endConnect = options.path == null && !this.encrypted ? beginTiming('net', 'connect') : undefined
      const candidates = resolver && resolver.resolve?.(this)
      this.pendingConnection = candidates ? candidates.then(connect) : this.encrypted ? Promise.resolve().then(connect) : connect()
      this.pendingConnection.then(peer => {
        this.#opening = undefined
        this.connecting = false
        if (this.destroyed) {
          close(peer.id)
          return
        }
        this.#bound = undefined
        this.#attach(peer)
        if (this.encrypted) {
          this.authorized = true
          this.servername = servername ?? null
          this.alpnProtocol = peer.tls?.alpnProtocol || false
        }
        this.emit('connect')
        if (this.encrypted) {
          this.emit('secureConnect')
          sessionEvents(this)
        }
        this.emit('ready')
        endConnect?.({ host: peer.address, port: peer.port })
        const reader = readers.get(this)
        if (reader) readInto(this, reader)
      }, error => {
        this.#opening = undefined
        this.connecting = false
        if (!this.destroyed) this.destroy(error)
      })
      return this
    }

    #attach(peer) {
      this.connecting = false
      this.pendingConnection = Promise.resolve(peer)
      this.peer = peer
      this.#resource.start()
      touchSocket(this)
      for (const [key, value] of this.options) socketOption(this, key, value)
    }

    get bytesRead() {
      return terminalStats.get(this)?.read ?? readers.get(this)?.consumed ?? this.#read
    }
    get bytesWritten() {
      // writableLength 以字符串码元计数，bytesWritten 还需按每个待写片段的编码计算字节。
      const terminal = terminalStats.get(this)
      let size = terminal ? terminal.written + terminal.writing : this.#written + this.#writing
      for (const { chunk, encoding } of this.writableBuffer) {
        size += typeof chunk === 'string' ? Buffer.byteLength(chunk, encoding) : chunk.length
      }
      return size
    }
    get remoteAddress() {
      return this.peer?.address
    }
    get remotePort() {
      return this.peer?.port
    }
    get remoteFamily() {
      return this.peer?.family
    }
    get localAddress() {
      return this.#bound?.address.address ?? this.peer?.localAddress
    }
    get localPort() {
      return this.#bound?.address.port ?? this.peer?.localPort
    }
    get localFamily() {
      return this.#bound?.address.family ?? this.peer?.family
    }
    ref() {
      this.#resource.ref()
      return this
    }
    unref() {
      this.#resource.unref()
      return this
    }
    resetAndDestroy() {
      if (!this.destroyed && (this.encrypted || this.peer?.path !== undefined || terminalStats.has(this))) {
        throw Object.assign(new TypeError('This handle type cannot be sent'), { code: 'ERR_INVALID_HANDLE_TYPE' })
      }
      if (this.connecting) this.once('connect', () => this.resetAndDestroy())
      else if (this.peer) {
        this.#reset = true
        this.destroy()
      } else if (this.#bound) {
        // 已预留但尚未建立连接，只需关闭本地句柄，没有可发送 TCP 重置的对端。
        this.destroy()
      } else this.destroy(Object.assign(new Error('Socket is closed'), { code: 'ERR_SOCKET_CLOSED' }))
      return this
    }
    get bufferSize() {
      return (this.peer || this.encrypted || terminalStats.has(this)) && !this.destroyed ? this.writableLength : undefined
    }
    get pending() {
      return this.connecting || (!this.peer && !this.#bound && (this.destroyed || !terminalStats.has(this)))
    }
    get readyState() {
      if (this.connecting) return 'opening'
      if (this.destroyed) return 'closed'
      if (this.readable) return this.writable ? 'open' : 'readOnly'
      return this.writable ? 'writeOnly' : 'closed'
    }
    setNoDelay(value) {
      return socketOption(this, 'noDelay', value === undefined || !!value)
    }
    setKeepAlive(value, initialDelay, interval, count) {
      if (value !== null && typeof value === 'object') {
        const settings = value
        value = settings.enable
        initialDelay = settings.initialDelay
        interval = settings.interval
        count = settings.count
      }
      // Node 在尚未连接时也转换时间参数。系统套接字仅支持开启或关闭保活。
      Math.trunc(initialDelay / 1000)
      if (interval !== undefined) Math.trunc(interval / 1000)
      return socketOption(this, 'keepAlive', !!value)
    }
    setTypeOfService(value) {
      if (Number.isNaN(value)) invalidArgumentType('tos', 'of type number', value)
      checkSocketInteger('tos', value, 255)
      return socketOption(this, 'trafficClass', value)
    }
    getTypeOfService() {
      return this.options.get('trafficClass') ?? 0
    }
    setTimeout(delay, listener) {
      if (this.destroyed) return this
      if (typeof delay !== 'number') invalidArgumentType('msecs', 'of type number', delay)
      if (!Number.isFinite(delay) || delay < 0) {
        throw Object.assign(new RangeError('The value of "msecs" is out of range. It must be a non-negative finite number. Received ' + delay), {
          code: 'ERR_OUT_OF_RANGE',
        })
      }
      this.timeout = delay
      touchSocket(this)
      if (listener !== undefined) {
        if (typeof listener !== 'function') invalidArgumentType('callback', 'of type function', listener)
        if (delay) this.once('timeout', listener)
        else this.off('timeout', listener)
      }
      return this
    }
    destroySoon() {
      if (this.writable) this.end()
      if (this.writableFinished) this.destroy()
      else this.once('finish', this.destroy)
    }
    end(data, encoding, callback) {
      super.end(data, encoding, callback)
      return this
    }
    pause() {
      const reader = readers.get(this)
      if (reader) reader.paused = true
      return super.pause()
    }
    resume() {
      const reader = readers.get(this)
      if (reader) {
        reader.paused = false
        readInto(this, reader)
      }
      return super.resume()
    }
    read(size) {
      const reader = readers.get(this)
      if (reader) {
        reader.paused = false
        readInto(this, reader)
      }
      return super.read(size)
    }

    address() {
      if (this.#bound) return this.#bound.address
      if (this.peer?.path !== undefined) return {}
      return this.peer ? { address: this.localAddress, port: this.localPort, family: this.remoteFamily } : {}
    }

    _read(size) {
      if (this.destroyed) return
      if (!this.peer) {
        this.once('connect', () => this._read(size))
        return
      }
      const reader = readers.get(this)
      if (reader) {
        readInto(this, reader)
        return
      }
      socketOperation(this, 'read').then(async data => {
        const waiting = notifications.get(this)
        if (waiting) await waiting
        if (this.destroyed) return
        if (data?.tickets) {
          deliverTickets(this, data.tickets)
          data = data.data
        }
        touchSocket(this)
        const chunk = data === null ? null : Buffer.from(data, 'base64')
        this.#read += chunk?.length ?? 0
        this.push(chunk)
        // 只向客户端写入的连接也要消费 EOF，才能触发 end 和服务端的 close。
        if (chunk === null) this.read(0)
      }).catch(error => this.destroy(error))
    }

    _write(chunk, encoding, done) {
      if (!this.connecting && !this.pendingConnection) {
        done(Object.assign(new Error('Socket is closed'), { code: 'ERR_SOCKET_CLOSED' }))
        return
      }
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding)
      this.#writing = data.length
      if (this.connecting) {
        // 自定义解析器取消后未必再调用回调，首笔写入由 connect 或 close 独立结算。
        const flush = () => {
          this.off('close', closed)
          this.#send(data, done)
        }
        const closed = () => {
          this.off('connect', flush)
          this.#writing = 0
          done(failure(Error, 'ERR_SOCKET_CLOSED_BEFORE_CONNECTION', 'Socket closed before the connection was established'))
        }
        this.once('connect', flush)
        this.once('close', closed)
        return
      }
      this.#send(data, done)
    }

    #send(data, done) {
      socketOperation(this, 'write', data.toString('base64')).then(size => {
        this.#writing = 0
        this.#written += size
        touchSocket(this)
        done()
      }, error => {
        this.#writing = 0
        done(error)
      })
    }

    _final(done) {
      if (this.connecting) {
        this.once('connect', () => this._final(done))
        return
      }
      if (!this.pendingConnection) {
        done()
        return
      }
      socketOperation(this, 'end').then(() => done(), done)
    }

    _destroy(error, callback) {
      this.#abort?.[Symbol.dispose]()
      this.#abort = undefined
      const done = failure => {
        callback(failure)
        process.nextTick(() => this.emit('close', !!failure))
      }
      this.connecting = false
      this.#read = readers.get(this)?.consumed ?? this.#read
      readers.delete(this)
      clearTimeout(this.idleTimer)
      this.#resource.stop()
      const reference = this.peer ?? this.#bound ?? this.#opening
      this.#opening?.cancel(error ?? Object.assign(new Error('Socket closed'), { code: 'ERR_SOCKET_CLOSED' }))
      this.#opening = undefined
      this.#bound = undefined
      if (reference && this.#reset) call('reset', reference.id, retained.has(this)).then(() => done(error), done)
      else if (reference) close(reference.id, retained.has(this)).then(() => done(error))
      else done(error)
    }
  }

  class TLSSocket extends Socket {
    #fragment = 16384
    constructor(socket, options) {
      options ??= socket ?? {}
      if (options.handle) throw Object.assign(new Error('A TCP reservation cannot provide TLS'), { code: 'ENOTSUP' })
      super(options)
      readers.delete(this)
      this.encrypted = true
      this.connecting = true
      this.authorized = false
      this.authorizationError = null
      this.server = options.server
      this.servername = null
      this.alpnProtocol = null
      const session = options.session
      if (session) this.setSession(session)
      this.on('newListener', name => {
        if (name === 'session' && this.peer?.tls) queueMicrotask(() => sessionEvents(this))
      })
    }

    setServername(value) {
      if (this.server) throw Object.assign(new Error('Expected a TLS client'), { code: 'ERR_TLS_SNI_FROM_SERVER' })
      if (typeof value !== 'string') invalidArgumentType('name', 'of type string', value)
      if (this.pendingConnection || this.peer) throw Object.assign(new Error('TLS connection already started'), { code: 'ERR_TLS_INVALID_STATE' })
      this.servername = value
    }
    setMaxSendFragment(value) {
      if (!Number.isInteger(value) || value < 512 || value > 16384) return false
      this.#fragment = value
      return true
    }
    _write(chunk, encoding, done) {
      if (typeof chunk === 'string') chunk = Buffer.from(chunk, encoding)
      let offset = 0
      const write = error => {
        if (error || offset === chunk.length) return done(error)
        const part = chunk.subarray(offset, offset + this.#fragment)
        offset += part.length
        super._write(part, encoding, write)
      }
      write()
    }
    disableRenegotiation() {
      socketOption(this, 'disableRenegotiation', true)
    }
    renegotiate(options, callback) {
      if (!options || typeof options !== 'object' || Array.isArray(options) ||
          (callback !== undefined && typeof callback !== 'function')) {
        throw Object.assign(new TypeError('Expected TLS options and an optional callback'), { code: 'ERR_INVALID_ARG_TYPE' })
      }
      if (this.destroyed) return
      if (!this.peer?.tls) {
        this.once('secureConnect', () => this.renegotiate(options, callback))
        return true
      }
      const reject = code => {
        if (callback) process.nextTick(callback, Object.assign(new Error(code), { code }))
        return false
      }
      if (this.getProtocol() === 'TLSv1.3') return reject('ERR_SSL_WRONG_SSL_VERSION')
      if (this.options.has('disableRenegotiation')) return reject('ERR_TLS_RENEGOTIATION_DISABLED')
      if (options.rejectUnauthorized === false) return reject('ERR_INVALID_ARG_VALUE')
      const requestCert = options.requestCert === undefined ? undefined : !!options.requestCert
      socketOperation(this, 'renegotiate', requestCert).then(details => {
        this.peer.tls = details
        this.emit('secure')
        callback?.(null)
      }, error => {
        if (/^ERR_/.test(error.message)) error.code = error.message
        callback?.(error)
      })
      return true
    }
    enableTrace() {
      if (this.destroyed) return null
      socketOption(this, 'trace', true)
    }
    setKeyCert(context) {
      if (this.destroyed) return
      setIdentity(this, context)
    }
    getEphemeralKeyInfo() {
      if (this.server || this.destroyed) return null
      const group = this.peer?.tls?.group
      const fields = namedGroups.get(group)
      if (fields) return { type: 'ECDH', name: fields[0], size: fields[1] }
      if (hybridGroups.has(group)) return { type: 'TLSGroup', name: hybridGroups.get(group), size: undefined }
      if (group >= 256 && group <= 260) return { type: 'DH', name: undefined, size: [2048, 3072, 4096, 6144, 8192][group - 256] }
      return { type: undefined, name: undefined, size: undefined }
    }
    getFinished() {
      return finishedState(this, 'getFinished')
    }
    getPeerFinished() {
      return finishedState(this, 'getPeerFinished')
    }
    getTLSTicket() {
      if (this.destroyed) return null
      const ticket = this.peer?.tls?.ticket
      if (ticket) return Buffer.from(ticket, 'base64')
    }
    getSession() {
      if (this.destroyed) return null
      const session = this.peer?.tls?.session
      if (!session) return
      if (!this.server) retained.add(this)
      return Buffer.from(session, 'base64')
    }
    setSession(session) {
      if (session === undefined) return
      if (typeof session === 'string') session = Buffer.from(session, 'latin1')
      if (!ArrayBuffer.isView(session)) {
        if (this.destroyed) throw new TypeError('Cannot set a session on a closed TLS socket')
        throw Object.assign(new TypeError('Session must be a buffer'), { code: 'ERR_INVALID_ARG_TYPE' })
      }
      if (this.destroyed || this.peer) return
      offered.set(this, Buffer.from(session.buffer, session.byteOffset, session.byteLength).toString('base64'))
    }
    isSessionReused() {
      if (this.destroyed) return null
      return !!this.peer?.tls?.reused
    }
    getSharedSigalgs() {
      return this.peer?.tls?.sharedSigalgs?.slice() ?? []
    }
    getProtocol() {
      if (this.destroyed) return null
      return this.peer?.tls?.protocol ?? (system.tlsProtocols && !system.tlsProtocols.includes('TLSv1.3') ? 'TLSv1.2' : 'TLSv1.3')
    }
    getCipher() {
      if (this.destroyed) return null
      const standardName = this.peer?.tls?.cipher
      if (!standardName) return
      const name = standardName.includes('_WITH_') ? standardName
        .replace(/^TLS_(?:RSA_)?/, '').replace('_WITH_', '-').replace(/^WITH_/, '')
        .replace(/AES_(\d+)/, 'AES$1').replace('_CBC_', '_').replace('_POLY1305_SHA256', '_POLY1305')
        .replaceAll('_', '-') : standardName
      return { name, standardName, version: this.getProtocol() }
    }
    getPeerCertificate(detailed) {
      return this.getPeerX509Certificate()?.toLegacyObject() ?? {}
    }
    getCertificate() {
      return this.getX509Certificate()?.toLegacyObject() ?? {}
    }
    getPeerX509Certificate(detailed) {
      const tls = this.peer?.tls
      if (!tls?.certificate) return
      const chain = [tls.certificate, ...(tls.issuers ?? [])].map(value => Buffer.from(value, 'base64'))
      return X509Certificate.fromChain(chain)
    }
    getX509Certificate() {
      const raw = this.peer?.tls?.localCertificate
      return raw ? new X509Certificate(Buffer.from(raw, 'base64')) : undefined
    }
  }

  // 按系统握手回执区分状态，未请求客户端证书的服务端也可能已经完成握手。
  function finishedState(socket, method) {
    if (socket.destroyed) return null
    if (!socket.peer?.tls) return undefined
    throw Object.assign(new Error(method + ' is unavailable after an Android system TLS handshake'), { code: 'ENOTSUP' })
  }

  TLSSocket.prototype.exportKeyingMaterial = hostMethod('exportKeyingMaterial', async function (length, label, context) {
    if (typeof length !== 'number') invalidArgumentType('length', 'of type number', length)
    if (!Number.isInteger(length) || length < 1 || length > 0xffffffff) {
      const expected = Number.isInteger(length) ? '>= 1 && <= 4294967295' : 'an integer'
      throw Object.assign(new RangeError('The value of "length" is out of range. It must be ' +
        expected + '. Received ' + length), { code: 'ERR_OUT_OF_RANGE' })
    }
    if (typeof label !== 'string') invalidArgumentType('label', 'of type string', label)
    if (context !== undefined && !ArrayBuffer.isView(context)) {
      invalidArgumentType('context', 'an instance of Buffer, TypedArray, or DataView', context)
    }
    if (!this.peer?.tls || this.destroyed) {
      throw Object.assign(new Error('TLS socket connection must be securely established'), { code: 'ERR_TLS_INVALID_STATE' })
    }
    if (/[^\x01-\x7f]/.test(label)) {
      throw Object.assign(new TypeError('Expected an ASCII label'), { code: 'ERR_INVALID_ARG_VALUE' })
    }
    const data = context === undefined ? null : Buffer.from(context.buffer, context.byteOffset, context.byteLength).toString('base64')
    try {
      const result = await socketOperation(this, 'exportKeyingMaterial', length, label, data)
      return Buffer.from(result, 'base64')
    } catch (error) {
      if (/^E[A-Z_]+$/.test(error.message)) error.code = error.message
      throw error
    }
  })
  // hostMethod 的首个参数供同步调用转换使用，对脚本暴露原始三个参数。
  Object.defineProperty(TLSSocket.prototype.exportKeyingMaterial, 'length', { value: 3 })

  class DatagramSocket extends EventEmitter {
    #resource = new ResourceReference('UDPWrap')
    constructor(options, callback) {
      super()
      this.type = typeof options === 'string' ? options : options.type
      this.queued = 0
      this.queuedBytes = 0
      if (!['udp4', 'udp6'].includes(this.type)) throw new TypeError('Expected udp4 or udp6')
      this.#resource.start()
      if (callback) this.on('message', callback)
    }

    ref() {
      this.#resource.ref()
      return this
    }
    unref() {
      this.#resource.unref()
      return this
    }

    bind(port, host, callback = undefined) {
      if (port === undefined) port = 0
      if (this.closed) throw Object.assign(new Error('Socket closed'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' })
      if (this.pending) throw Object.assign(new Error('Socket already bound'), { code: 'ERR_SOCKET_ALREADY_BOUND' })
      if (typeof port === 'function') {
        callback = port
        port = 0
      }
      if (typeof host === 'function') {
        callback = host
        host = undefined
      }
      if (typeof port === 'object') {
        host = port.address
        port = port.port ?? 0
      }
      const family = this.type === 'udp4' ? 4 : 6
      if (!host || host === 'localhost') host = family === 4 ? '127.0.0.1' : '::1'
      if (callback) this.once('listening', callback)
      this.bound = true
      this.pending = call('bindDatagram', host, Number(port), family)
      this.pending.then(peer => {
        if (this.closed) {
          close(peer.id)
          return
        }
        this.peer = peer
        this.binding = { localAddress: peer.localAddress, localPort: peer.localPort }
        this.emit('listening')
        receiveDatagrams(this, peer)
      }, error => {
        this.bound = false
        this.pending = undefined
        if (callback) this.off('listening', callback)
        this.emit('error', error)
      })
      return this
    }

    connect(port, host, callback) {
      if (typeof host === 'function') {
        callback = host
        host = undefined
      }
      if (this.closed) throw Object.assign(new Error('Socket closed'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' })
      if (this.pending && !this.bound) {
        throw Object.assign(new Error('Socket already connected'), { code: 'ERR_SOCKET_DGRAM_IS_CONNECTED' })
      }
      if (callback) this.once('connect', callback)
      const local = this.type === 'udp4' ? '127.0.0.1' : '::1'
      datagramReady(this, port, host || local, false, true).catch(error => {
        if (callback) this.off('connect', callback)
        this.emit('error', error)
      })
    }

    send(data, ...args) {
      const callback = typeof args.at(-1) === 'function' ? args.pop() : undefined
      let message = Array.isArray(data) ? Buffer.concat(data.map(item => Buffer.from(item))) : Buffer.from(data)
      if (args.length >= 3 || (args.length === 2 && typeof args[1] === 'number')) {
        const [offset, length] = args.splice(0, 2)
        message = message.subarray(offset, offset + length)
      }
      if (!this.pending) {
        if (system[this.type]) this.bind(0, system[this.type])
        else this.connect(...args)
      } else if (!this.bound && args.length) {
        throw Object.assign(new Error('Cannot change a connected UDP destination'), { code: 'ERR_SOCKET_DGRAM_IS_CONNECTED' })
      }
      if (this.bound && !args.length) throw new TypeError('Expected a destination port')
      this.queued++
      this.queuedBytes += message.length
      this.pending.then(peer => {
        if (this.closed) throw new Error('Socket closed')
        if (this.bound) {
          const destination = args[1] ?? (this.type === 'udp4' ? '127.0.0.1' : '::1')
          return call('sendDatagram', peer.id, destination, Number(args[0]), message.toString('base64'))
        }
        return call('write', peer.id, message.toString('base64'))
      }).finally(() => {
        this.queued--
        this.queuedBytes -= message.length
      }).then(size => callback?.(null, size), error => {
        if (callback) callback(error)
        else if (this.peer) this.emit('error', error)
      })
    }

    sendto(...args) {
      return this.send(...args)
    }
    getSendQueueCount() {
      return this.queued
    }
    getSendQueueSize() {
      return this.queuedBytes
    }
    #setOption(key, value) {
      const peer = this.peer
      if (!peer) throw Object.assign(new Error('Socket not bound'), { code: 'EBADF' })
      peer[key] = value
      call('option', peer.id, key, value).then(current => {
        if (current != null) peer[key] = current
      }, error => this.emit('error', error))
    }
    setBroadcast(enabled) {
      this.#setOption('broadcast', !!enabled)
    }
    setTTL(value) {
      return this.#ttl('ttl', value, 1)
    }
    setMulticastTTL(value) {
      return this.#ttl('multicastTTL', value, 0)
    }
    #ttl(key, value, minimum) {
      if (typeof value !== 'number') throw Object.assign(new TypeError('Expected a number'), { code: 'ERR_INVALID_ARG_TYPE' })
      if (!this.peer) throw Object.assign(new Error('Socket is not bound'), { code: 'EBADF' })
      if (!Number.isFinite(value) || Math.trunc(value) < minimum || Math.trunc(value) > 255) {
        throw Object.assign(new Error('Invalid TTL'), { code: 'EINVAL' })
      }
      this.#setOption(key, Math.trunc(value))
      return value
    }
    setMulticastLoopback(enabled) {
      if (!this.peer) throw Object.assign(new Error('Socket is not bound'), { code: 'EBADF' })
      this.#setOption('multicastLoopback', !!enabled)
      return enabled
    }
    setMulticastInterface(address) {
      if (typeof address !== 'string') throw Object.assign(new TypeError('Invalid interface'), { code: 'ERR_INVALID_ARG_TYPE' })
      if (!this.peer) throw Object.assign(new Error('Socket is not bound'), { code: 'EBADF' })
      if (isIP(address) !== (this.type === 'udp4' ? 4 : 6)) throw Object.assign(new Error('Invalid interface'), { code: 'EINVAL' })
      this.#setOption('multicastInterface', address)
    }
    setRecvBufferSize(size) {
      this.#bufferSize('recvBufferSize', size)
    }
    setSendBufferSize(size) {
      this.#bufferSize('sendBufferSize', size)
    }
    #bufferSize(name, size) {
      if (!Number.isInteger(size) || size < 0) {
        throw Object.assign(new RangeError('Expected a non-negative buffer size'), { code: 'ERR_SOCKET_BAD_BUFFER_SIZE' })
      }
      if (!this.peer || size > 0x7fffffff) {
        throw Object.assign(new Error('Cannot set socket buffer size'), { code: 'ERR_SOCKET_BUFFER_SIZE' })
      }
      if (size) this.#setOption(name, size)
    }
    getRecvBufferSize() {
      if (!this.peer) throw Object.assign(new Error('Socket not bound'), { code: 'ERR_SOCKET_BUFFER_SIZE' })
      return this.peer.recvBufferSize
    }
    getSendBufferSize() {
      if (!this.peer) throw Object.assign(new Error('Socket not bound'), { code: 'ERR_SOCKET_BUFFER_SIZE' })
      return this.peer.sendBufferSize
    }
    disconnect() {
      if (!this.peer || this.bound) {
        throw Object.assign(new Error('Socket not connected'), { code: 'ERR_SOCKET_DGRAM_NOT_CONNECTED' })
      }
      if (!this.binding) {
        close(this.peer.id)
        this.pending = this.peer = null
        return
      }
      this.bound = true
      Object.assign(this.peer, this.binding)
      this.pending = this.pending.then(async peer => {
        await call('disconnectDatagram', peer.id)
        return peer
      })
      this.pending.catch(error => {
        if (!this.closed) this.emit('error', error)
      })
    }

    address() {
      if (!this.peer) throw Object.assign(new Error('Socket not bound'), { code: 'EBADF' })
      return { address: this.peer.localAddress, port: this.peer.localPort, family: this.peer.family }
    }

    remoteAddress() {
      if (!this.peer || this.bound) {
        throw Object.assign(new Error('Socket not connected'), { code: 'ERR_SOCKET_DGRAM_NOT_CONNECTED' })
      }
      const { address, port, family } = this.peer
      return { address, port, family }
    }

    close(callback) {
      if (this.closed) throw Object.assign(new Error('Not running'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' })
      if (callback) this.once('close', callback)
      this.closed = true
      this.#resource.stop()
      const cleanup = this.peer ? call('close', this.peer.id) : Promise.resolve()
      this.peer = undefined
      cleanup.catch(error => this.emit('error', error)).finally(() => this.emit('close'))
      return this
    }
    async [Symbol.asyncDispose]() {
      if (!this.closed) await disposeListener(this)
    }
  }

  async function receiveDatagrams(socket, peer) {
    while (!socket.closed && socket.peer === peer) {
      try {
        const data = await call('read', peer.id)
        if (socket.closed || socket.peer !== peer) return
        const message = Buffer.from(data.data, 'base64')
        const { address, family, port } = data
        socket.emit('message', message, { address, family, port, size: message.length })
      } catch (error) {
        if (!socket.closed && socket.peer === peer) socket.emit('error', error)
        return
      }
    }
  }

  async function datagramReady(socket, port, address, bind, resolveHost = false) {
    const family = socket.type === 'udp4' ? 4 : 6
    const host = address || (family === 4 ? '127.0.0.1' : '::1')
    if (socket.closed) throw Object.assign(new Error('Socket closed'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' })
    if (socket.pending && (bind || !socket.bound)) {
      const code = bind ? 'ERR_SOCKET_ALREADY_BOUND' : 'ERR_SOCKET_DGRAM_IS_CONNECTED'
      throw Object.assign(new Error('Socket already in use'), { code })
    }
    if (typeof address !== 'string' && address != null) {
      throw Object.assign(new TypeError('Expected a numeric address'), { code: 'ERR_INVALID_ARG_TYPE' })
    }
    if (!resolveHost && isIP(host) !== family) throw Object.assign(new TypeError('Invalid address'), { code: 'ERR_INVALID_ARG_VALUE' })
    if (!['number', 'string'].includes(typeof port) || !String(port).trim() ||
        !Number.isInteger(+port) || +port < (bind ? 0 : 1) || +port > 65535) {
      throw Object.assign(new RangeError('Invalid port'), { code: 'ERR_SOCKET_BAD_PORT' })
    }
    const previous = socket.pending
    if (previous) {
      socket.bound = false
      socket.pending = previous.then(async peer => {
        const address = await call('connectDatagram', peer.id, host, +port)
        return Object.assign(peer, address)
      })
    } else {
      socket.pending = bind ? call('bindDatagram', host, +port, family) : call('connect', host, +port, 'UDP', family)
    }
    try {
      const peer = await socket.pending
      if (socket.closed) {
        await close(peer.id)
        throw Object.assign(new Error('Socket closed'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' })
      }
      socket.peer = peer
      socket.bound = bind
      if (bind) socket.binding = { localAddress: peer.localAddress, localPort: peer.localPort }
      setImmediate(() => {
        if (socket.closed || socket.peer !== peer) return
        if (!previous) socket.emit('listening')
        if (!bind) socket.emit('connect')
        if (!previous) receiveDatagrams(socket, peer)
      })
      if (bind) return socket.address()
    } catch (error) {
      socket.pending = previous
      socket.bound = !!previous
      throw error
    }
  }

  DatagramSocket.prototype.bindSync = hostMethod('bindSync', function (options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw Object.assign(new TypeError('Expected bind options'), { code: 'ERR_INVALID_ARG_TYPE' })
    }
    if (options.fd != null) throw Object.assign(new Error('Raw descriptors are not supported'), { code: 'EACCES' })
    return datagramReady(this, options.port ?? 0, options.address, true)
  })
  DatagramSocket.prototype.connectSync = hostMethod('connectSync', function (port, address) {
    return datagramReady(this, port, address, false)
  })
  for (const action of ['add', 'drop']) {
    for (const specific of [false, true]) {
      const name = action + (specific ? 'SourceSpecificMembership' : 'Membership')
      DatagramSocket.prototype[name] = hostMethod(name, async function (...args) {
        const source = specific ? args.shift() : null
        const [group, local] = args
        if (this.closed) throw Object.assign(new Error('Not running'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' })
        if (specific) {
          if (typeof source !== 'string') invalidArgumentType('sourceAddress', 'of type string', source)
          if (typeof group !== 'string') invalidArgumentType('groupAddress', 'of type string', group)
        } else if (!group) {
          throw Object.assign(new TypeError('The "multicastAddress" argument must be specified'), { code: 'ERR_MISSING_ARGS' })
        }
        if (typeof group !== 'string') {
          throw Object.assign(new TypeError('Expected a multicast address'), { code: 'ERR_INVALID_ARG_TYPE' })
        }
        if (!this.peer || this.closed) throw Object.assign(new Error('Socket not bound'), { code: 'EBADF' })
        try {
          await call('membership', this.peer.id, group, local, source, action === 'add')
        } catch (error) {
          if (/^E[A-Z]+$/.test(error.message)) error.code = error.message
          throw error
        }
      })
    }
  }

  enumerableMethods(DatagramSocket, [
    'bind', 'connect', 'disconnect', 'send', 'sendto', 'close', 'address', 'remoteAddress',
    'setBroadcast', 'setTTL', 'setMulticastTTL', 'setMulticastLoopback', 'setMulticastInterface',
    'ref', 'unref', 'setRecvBufferSize', 'setSendBufferSize', 'getRecvBufferSize', 'getSendBufferSize',
    'getSendQueueSize', 'getSendQueueCount', Symbol.asyncDispose,
  ])
  // send 可接收两套签名，宿主同步方法另有私有调度参数。公开长度保留 Node 的调用约定。
  for (const [name, value] of Object.entries({
    send: 6, sendto: 6, bindSync: 0, connectSync: 2,
    addMembership: 2, dropMembership: 2, addSourceSpecificMembership: 3, dropSourceSpecificMembership: 3,
  })) {
    Object.defineProperty(DatagramSocket.prototype[name], 'length', { value })
  }
  Object.defineProperty(Socket, 'name', { value: 'Socket' })
  Object.defineProperty(TLSSocket, 'name', { value: 'TLSSocket' })
  enumerableMethods(Socket, ['setTimeout', 'setNoDelay', 'setKeepAlive', 'setTypeOfService', 'getTypeOfService',
    'address', 'resetAndDestroy', 'destroySoon', 'connect', 'ref', 'unref', 'end', 'pause', 'resume', 'read'])
  for (const name of ['bytesRead', 'bytesWritten', 'remoteAddress', 'remoteFamily', 'remotePort',
    'localAddress', 'localFamily', 'localPort', 'bufferSize', 'readyState']) {
    Object.defineProperty(Socket.prototype, name, {
      enumerable: name !== 'bufferSize' && name !== 'readyState', configurable: false,
    })
  }
  enumerableMethods(TLSSocket, ['disableRenegotiation', 'renegotiate', 'exportKeyingMaterial', 'setMaxSendFragment',
    'setServername', 'setSession', 'getSession', 'getPeerCertificate', 'getCertificate', 'getPeerX509Certificate',
    'getX509Certificate', 'setKeyCert', 'getCipher', 'getSharedSigalgs', 'getEphemeralKeyInfo',
    'getProtocol', 'getFinished', 'getPeerFinished', 'getTLSTicket', 'isSessionReused', 'enableTrace'])
  // 工厂负责建立信号绑定并设置初始超时，实例 connect 不重设用户已配置的计时器。
  function createClient(args, secure) {
    const [options, callback] = optionsFor(args)
    const socket = secure ? new TLSSocket(undefined, { signal: options.signal }) : new Socket(options)
    if (options.timeout) socket.setTimeout(options.timeout)
    return socket.connect(options, callback)
  }
  const connect = (...args) => createClient(args, false)
  const servers = createServerTypes(call, Socket, TLSSocket, attachSocket, system.boundSockets, !!pipes)
  return {
    net: {
      ...servers.net, ...familyDefaults, isIP, isIPv4, isIPv6, Socket, Stream: Socket,
      BlockList, SocketAddress, connect, createConnection: connect,
    },
    tls: Object.assign(tlsContext(system), {
      ...servers.tls, TLSSocket, checkServerIdentity, connect: (...args) => createClient(args, true),
      convertALPNProtocols,
    }),
    dgram: { Socket: DatagramSocket, createSocket: (options, callback) => new DatagramSocket(options, callback) },
  }
}
