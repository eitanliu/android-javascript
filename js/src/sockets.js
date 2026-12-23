import ipaddr from 'ipaddr.js'
import EventEmitter from '@jspm/core/nodelibs/events'
import { Duplex } from '@jspm/core/nodelibs/stream'
import { createServerTypes } from './server'

const isIPv4 = address => typeof address === 'string' && ipaddr.IPv4.isValidFourPartDecimal(address)
const isIPv6 = address => typeof address === 'string' && ipaddr.IPv6.isValid(address)
const isIP = address => isIPv4(address) ? 4 : isIPv6(address) ? 6 : 0

function dnsModules(call) {
  async function lookup(host, options = {}) {
    const family = typeof options === 'number' ? options : options.family ?? 0
    const records = await call('lookup', host, family)
    return options.all ? records : records[0]
  }
  const resolve = family => async host => {
    const entries = await lookup(host, { family, all: true })
    return entries.map(entry => entry.address)
  }
  const promises = { lookup, resolve4: resolve(4), resolve6: resolve(6) }
  promises.resolve = (host, type = 'A') => {
    if (type === 'A') return promises.resolve4(host)
    if (type === 'AAAA') return promises.resolve6(host)
    return Promise.reject(new Error('Only A and AAAA are supported'))
  }
  const dns = { promises }
  for (const [method, fn] of Object.entries(promises)) {
    dns[method] = (...args) => {
      const callback = args.pop()
      if (typeof callback !== 'function') throw new TypeError('Missing DNS callback')
      fn(...args).then(result => {
        if (method === 'lookup' && !Array.isArray(result)) callback(null, result.address, result.family)
        else callback(null, result)
      }, callback)
    }
  }
  return { dns, 'dns/promises': promises }
}

function optionsFor(args) {
  const callback = typeof args.at(-1) === 'function' ? args.pop() : undefined
  if (typeof args[0] === 'object') return [args[0], callback]
  const [port, host, options] = args
  if (typeof host === 'object') return [{ ...host, port }, callback]
  return [{ ...options, port, host }, callback]
}

export function socketModules(request) {
  const call = (...args) => request('socket', args).promise
  const close = id => call('close', id).catch(() => {})

  class Socket extends Duplex {
    constructor(options = {}) {
      super({ allowHalfOpen: options.allowHalfOpen ?? false, autoDestroy: true })
      this.connecting = false
      this.bytesRead = 0
      this.bytesWritten = 0
      this.encrypted = false
    }

    connect(...args) {
      if (this.pendingConnection || this.destroyed) throw new Error('Socket already used')
      const [options, callback] = optionsFor(args)
      const { host = 'localhost', port, family = 0 } = options
      if (options.path) throw new Error('Unix sockets unsupported')
      if (this.encrypted && (options.rejectUnauthorized === false || (options.servername && options.servername !== host))) {
        throw new Error('TLS requires the authorized hostname and certificate verification')
      }
      if (callback) this.once(this.encrypted ? 'secureConnect' : 'connect', callback)
      this.connecting = true
      this.pendingConnection = call('connect', host, Number(port), this.encrypted ? 'TLS' : 'TCP', family)
      this.pendingConnection.then(peer => {
        this.connecting = false
        if (this.destroyed) {
          close(peer.id)
          return
        }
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
    }

    address() {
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
        done()
      }, done)
    }

    _final(done) {
      this.operation('end').then(() => done(), done)
    }

    _destroy(error, done) {
      if (this.peer) close(this.peer.id).then(() => done(error))
      else done(error)
    }
  }

  class TLSSocket extends Socket {
    constructor(options) {
      super(options)
      this.encrypted = true
      this.authorized = false
    }

    getProtocol() {
      return this.peer?.protocol ?? null
    }
  }

  class DatagramSocket extends EventEmitter {
    constructor(options, callback) {
      super()
      this.type = typeof options === 'string' ? options : options.type
      if (!['udp4', 'udp6'].includes(this.type)) throw new TypeError('Expected udp4 or udp6')
      if (callback) this.on('message', callback)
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
        this.receive()
      }, error => this.emit('error', error))
      return this
    }

    async receive() {
      while (!this.closed) {
        try {
          const data = await call('read', this.peer.id)
          if (this.closed) return
          const message = Buffer.from(data, 'base64')
          this.emit('message', message, { ...this.remoteAddress(), size: message.length })
        } catch (error) {
          if (!this.closed) this.emit('error', error)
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
      else if (args.length) throw new Error('Cannot change a connected UDP destination')
      this.pending.then(peer => {
        if (this.closed) throw new Error('Socket closed')
        return call('write', peer.id, message.toString('base64'))
      }).then(size => callback?.(null, size), error => {
        if (callback) callback(error)
        else if (this.peer) this.emit('error', error)
      })
    }

    address() {
      if (!this.peer) throw new Error('Socket not bound')
      return { address: this.peer.localAddress, port: this.peer.localPort, family: this.peer.family }
    }

    remoteAddress() {
      if (!this.peer) throw new Error('Socket not connected')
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

  const connect = (...args) => new Socket().connect(...args)
  const servers = createServerTypes(call, Socket, TLSSocket)
  return {
    ...dnsModules(call),
    net: { ...servers.net, isIP, isIPv4, isIPv6, Socket, connect, createConnection: connect },
    tls: { ...servers.tls, TLSSocket, connect: (...args) => new TLSSocket().connect(...args) },
    dgram: { Socket: DatagramSocket, createSocket: (options, callback) => new DatagramSocket(options, callback) },
  }
}
