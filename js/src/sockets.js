import EventEmitter from '@jspm/core/nodelibs/events'
import { Duplex } from '@jspm/core/nodelibs/stream'
import { consumeSocket, createServerTypes } from './server'
import { isIP, isIPv4, isIPv6, BlockList, SocketAddress, familyOptions } from './addresses'
import { checkServerIdentity, X509Certificate } from './certificates'
import { tlsContext, tlsPolicy } from './tls-context'

function optionsFor(args) {
  const callback = typeof args.at(-1) === 'function' ? args.pop() : undefined
  if (typeof args[0] === 'object') return [args[0], callback]
  const [port, host, options] = args
  if (typeof host === 'object') return [{ ...host, port }, callback]
  return [{ ...options, port, host }, callback]
}

export function socketModules(request, system) {
  const call = (...args) => request('socket', args).promise
  const close = id => call('close', id).catch(() => {})
  const familyDefaults = familyOptions()

  class Socket extends Duplex {
    #bound
    constructor(options = {}) {
      super({ allowHalfOpen: options.allowHalfOpen ?? false, autoDestroy: true })
      this.connecting = false
      this.bytesRead = 0
      this.bytesWritten = 0
      this.encrypted = false
      this.options = new Map()
      this.timeout = 0
      if (options.handle != null) {
        this.#bound = consumeSocket(options.handle)
        const { address, port, family } = this.#bound.address
        this.localAddress = address
        this.localFamily = family
        this.localPort = port
      }
    }

    connect(...args) {
      if (this.pendingConnection || this.destroyed) throw new Error('Socket already used')
      const [options, callback] = optionsFor(args)
      const { host = 'localhost', port, family = 0 } = options
      if (options.path) throw new Error('Unix sockets unsupported')
      if (this.encrypted && (options.rejectUnauthorized === false || (options.servername && options.servername !== host))) {
        throw new Error('TLS requires the authorized hostname and certificate verification')
      }
      const policy = this.encrypted ? tlsPolicy(options) : undefined
      if (callback) this.once(this.encrypted ? 'secureConnect' : 'connect', callback)
      this.connecting = true
      if (options.timeout !== undefined) this.setTimeout(options.timeout)
      if (options.noDelay !== undefined) this.setNoDelay(options.noDelay)
      if (options.keepAlive !== undefined) this.setKeepAlive(options.keepAlive)
      const automatic = options.autoSelectFamily ?? familyDefaults.getDefaultAutoSelectFamily()
      const timeout = options.autoSelectFamilyAttemptTimeout ?? familyDefaults.getDefaultAutoSelectFamilyAttemptTimeout()
      this.pendingConnection = this.#bound
        ? call('connectBound', this.#bound.id, host, Number(port), family)
        : call('connect', host, Number(port), this.encrypted ? 'TLS' : 'TCP', family,
          automatic && !family ? timeout : 0, policy)
      this.pendingConnection.then(peer => {
        this.connecting = false
        if (this.destroyed) {
          close(peer.id)
          return
        }
        this.#bound = undefined
        this.attach(peer)
        if (this.encrypted) this.authorized = true
        this.emit('connect')
        if (this.encrypted) this.emit('secureConnect')
        this.emit('ready')
      }, error => {
        this.connecting = false
        this.destroy(error)
      })
      return this
    }

    attach(peer) {
      this.pendingConnection = Promise.resolve(peer)
      this.peer = peer
      this.remoteAddress = peer.address
      this.remotePort = peer.port
      this.remoteFamily = peer.family
      this.localAddress = peer.localAddress
      this.localPort = peer.localPort
      this.localFamily = peer.family
      this.touch()
      for (const [key, value] of this.options) this.option(key, value)
    }

    get bufferSize() {
      return this.peer && !this.destroyed ? this.writableLength : undefined
    }
    get pending() {
      return this.connecting || (!this.peer && !this.#bound)
    }
    get readyState() {
      if (this.connecting) return 'opening'
      if (this.destroyed) return 'closed'
      if (this.readable) return this.writable ? 'open' : 'readOnly'
      return this.writable ? 'writeOnly' : 'closed'
    }
    option(key, value) {
      this.options.set(key, value)
      if (this.peer) this.operation('option', key, value).catch(error => this.destroy(error))
      return this
    }
    setNoDelay(value = true) {
      return this.option('noDelay', !!value)
    }
    setKeepAlive(value = false) {
      return this.option('keepAlive', !!value)
    }
    setTypeOfService(value) {
      if (!Number.isInteger(value) || value < 0 || value > 255) throw new RangeError('Invalid traffic class')
      return this.option('trafficClass', value)
    }
    getTypeOfService() {
      return this.options.get('trafficClass') ?? 0
    }
    touch() {
      clearTimeout(this.idleTimer)
      if (this.timeout) this.idleTimer = setTimeout(() => this.emit('timeout'), this.timeout)
    }
    setTimeout(delay, listener) {
      if (!Number.isFinite(delay) || delay < 0) throw new RangeError('Invalid timeout')
      this.timeout = delay
      if (listener) {
        if (delay) this.once('timeout', listener)
        else this.off('timeout', listener)
      }
      this.touch()
      return this
    }
    destroySoon() {
      if (this.writableFinished) this.destroy()
      else this.end(() => this.destroy())
    }

    address() {
      if (this.#bound) return this.#bound.address
      return this.peer && { address: this.localAddress, port: this.localPort, family: this.remoteFamily }
    }

    async operation(method, ...args) {
      if (!this.pendingConnection) throw new Error('Socket not connected')
      const peer = await this.pendingConnection
      if (this.destroyed) throw new Error('Socket closed')
      return call(method, peer.id, ...args)
    }

    _read() {
      this.operation('read').then(data => {
        if (this.destroyed) return
        this.touch()
        const chunk = data === null ? null : Buffer.from(data, 'base64')
        this.bytesRead += chunk?.length ?? 0
        this.push(chunk)
        // 只向客户端写入的连接也要消费 EOF，才能触发 end 和服务端的 close。
        if (chunk === null) this.read(0)
      }, error => this.destroy(error))
    }

    _write(chunk, encoding, done) {
      this.operation('write', Buffer.from(chunk).toString('base64')).then(size => {
        this.bytesWritten += size
        this.touch()
        done()
      }, done)
    }

    _final(done) {
      this.operation('end').then(() => done(), done)
    }

    _destroy(error, done) {
      clearTimeout(this.idleTimer)
      const reference = this.peer ?? this.#bound
      this.#bound = undefined
      if (reference) close(reference.id).then(() => done(error))
      else done(error)
    }
  }

  class TLSSocket extends Socket {
    constructor(options) {
      if (options?.handle) throw Object.assign(new Error('A TCP reservation cannot provide TLS'), { code: 'ENOTSUP' })
      super(options)
      this.encrypted = true
      this.authorized = false
    }

    getProtocol() {
      return this.peer?.tls?.protocol ?? null
    }
    getCipher() {
      const name = this.peer?.tls?.cipher
      return name ? { name, standardName: name, version: this.getProtocol() } : null
    }
    getPeerCertificate() {
      return this.getPeerX509Certificate()?.toLegacyObject() ?? {}
    }
    getCertificate() {
      return this.getX509Certificate()?.toLegacyObject() ?? {}
    }
    getPeerX509Certificate() {
      const raw = this.peer?.tls?.certificate
      return raw ? new X509Certificate(Buffer.from(raw, 'base64')) : undefined
    }
    getX509Certificate() {
      const raw = this.peer?.tls?.localCertificate
      return raw ? new X509Certificate(Buffer.from(raw, 'base64')) : undefined
    }
  }

  class DatagramSocket extends EventEmitter {
    constructor(options, callback) {
      super()
      this.type = typeof options === 'string' ? options : options.type
      this.queued = 0
      this.queuedBytes = 0
      if (!['udp4', 'udp6'].includes(this.type)) throw new TypeError('Expected udp4 or udp6')
      if (callback) this.on('message', callback)
    }

    bind(port = 0, host, callback) {
      if (this.pending || this.closed) throw new Error('Socket already used')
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
        this.emit('listening')
        this.receive(peer)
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
      if (this.pending || this.closed) throw new Error('Socket already used')
      if (callback) this.once('connect', callback)
      this.pending = call('connect', host ?? 'localhost', Number(port), 'UDP', this.type === 'udp4' ? 4 : 6)
      this.pending.then(peer => {
        if (this.closed) {
          close(peer.id)
          return
        }
        this.peer = peer
        this.emit('listening')
        this.emit('connect')
        this.receive(peer)
      }, error => this.emit('error', error))
      return this
    }

    async receive(peer) {
      while (!this.closed && this.peer === peer) {
        try {
          const data = await call('read', peer.id)
          if (this.closed || this.peer !== peer) return
          const message = Buffer.from(this.bound ? data.data : data, 'base64')
          const { address, family, port } = this.bound ? data : this.remoteAddress()
          this.emit('message', message, { address, family, port, size: message.length })
        } catch (error) {
          if (!this.closed && this.peer === peer) this.emit('error', error)
          return
        }
      }
    }

    send(data, ...args) {
      const callback = typeof args.at(-1) === 'function' ? args.pop() : undefined
      let message = Array.isArray(data) ? Buffer.concat(data.map(item => Buffer.from(item))) : Buffer.from(data)
      if (args.length >= 3 || (args.length === 2 && typeof args[1] === 'number')) {
        const [offset, length] = args.splice(0, 2)
        message = message.subarray(offset, offset + length)
      }
      if (!this.pending) this.connect(...args)
      else if (!this.bound && args.length) throw new Error('Cannot change a connected UDP destination')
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
    setOption(key, value) {
      if (!this.peer) throw new Error('Socket not bound')
      this.peer[key] = value
      call('option', this.peer.id, key, value).catch(error => this.emit('error', error))
      return this
    }
    setBroadcast(enabled) {
      return this.setOption('broadcast', !!enabled)
    }
    setRecvBufferSize(size) {
      this.setOption('recvBufferSize', size)
    }
    setSendBufferSize(size) {
      this.setOption('sendBufferSize', size)
    }
    getRecvBufferSize() {
      return this.peer.recvBufferSize
    }
    getSendBufferSize() {
      return this.peer.sendBufferSize
    }
    disconnect() {
      if (!this.peer || this.bound) throw new Error('Socket not connected')
      close(this.peer.id)
      this.pending = this.peer = null
    }

    address() {
      if (!this.peer) throw new Error('Socket not bound')
      return { address: this.peer.localAddress, port: this.peer.localPort, family: this.peer.family }
    }

    remoteAddress() {
      if (!this.peer || this.bound) throw new Error('Socket not connected')
      const { address, port, family } = this.peer
      return { address, port, family }
    }

    close(callback) {
      if (callback) this.once('close', callback)
      this.closed = true
      const cleanup = this.peer ? close(this.peer.id) : Promise.resolve()
      cleanup.then(() => this.emit('close'))
      return this
    }
  }

  const connect = (...args) => new Socket(typeof args[0] === 'object' ? args[0] : {}).connect(...args)
  const servers = createServerTypes(call, Socket, TLSSocket, system.boundSockets)
  return {
    net: {
      ...servers.net, ...familyDefaults, isIP, isIPv4, isIPv6, Socket, Stream: Socket,
      BlockList, SocketAddress, connect, createConnection: connect,
    },
    tls: Object.assign(tlsContext(system), {
      ...servers.tls, TLSSocket, checkServerIdentity, connect: (...args) => new TLSSocket().connect(...args),
      convertALPNProtocols(protocols, target) {
        target.ALPNProtocols = Array.isArray(protocols) ? Buffer.concat(protocols.map(protocol => {
          const bytes = Buffer.from(protocol)
          if (bytes.length > 255) throw new RangeError('ALPN protocol too long')
          return Buffer.concat([Buffer.of(bytes.length), bytes])
        })) : Buffer.from(protocols)
      },
    }),
    dgram: { Socket: DatagramSocket, createSocket: (options, callback) => new DatagramSocket(options, callback) },
  }
}
