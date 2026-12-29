import EventEmitter from './events'
import { applyIdentity, serverPolicy, TicketKeys } from './tls-context'
import { BlockList, isIP } from './addresses'
import { ResourceReference } from './resources'
import { invalidArgumentType } from './platform-operations'

const reserved = new WeakMap()
const rejection = EventEmitter.captureRejectionSymbol

// 等到 close 回调后再交还控制权，确保监听资源与尚未结束的连接都已释放。
export function disposeListener(listener) {
  return new Promise((resolve, reject) => {
    listener.once('error', reject)
    try {
      listener.close(failure => {
        listener.off('error', reject)
        if (failure) reject(failure)
        else resolve()
      })
    } catch (failure) {
      listener.off('error', reject)
      reject(failure)
    }
  })
}

export function enumerableMethods(Type, names) {
  for (const name of names) Object.defineProperty(Type.prototype, name, { enumerable: true })
}

function getSocket(object) {
  const state = reserved.get(object)
  if (!state) throw error('ERR_SOCKET_HANDLE_ADOPTED', 'Bound socket already consumed')
  return state
}

export function consumeSocket(object) {
  const state = getSocket(object)
  reserved.set(object, null)
  return state
}

function error(code, message, Type = Error) {
  return Object.assign(new Type(message), { code })
}

export function serverOptions(options, handler) {
  if (typeof options === 'function') return [{}, options]
  if (options != null && typeof options !== 'object') {
    invalidArgumentType('options', 'of type object', options)
  }
  return [options ?? {}, handler]
}

// Node 的 Server 既可直接调用，也可作为构造器或基类。
export function serverApi(Type) {
  Object.defineProperty(Type, 'name', { value: 'Server', configurable: true })
  const Server = new Proxy(Type, {
    apply(target, receiver, args) {
      return new target(...args)
    },
  })
  Object.defineProperty(Type.prototype, 'constructor', { value: Server, configurable: true, writable: true })
  function createServer(options, listener) {
    return new Server(options, listener)
  }
  return { Server, createServer }
}

export function isPipeAddress(value) {
  return typeof value === 'string' && !(Number(value) >= 0)
}

function listenOptions(args, pipes) {
  const callback = typeof args.at(-1) === 'function' ? args.pop() : undefined
  const [first, second, third] = args
  const bound = reserved.has(first) ? first : first?.handle
  if (bound != null) {
    if (!reserved.has(bound)) throw error('ERR_INVALID_ARG_VALUE', 'Expected a BoundSocket')
    const { address, port } = getSocket(bound).address
    return { host: address, port, backlog: first.backlog ?? 511, callback, bound }
  }
  const options = first && typeof first === 'object' ? first : pipes && isPipeAddress(first) ? { path: first } : {
    port: first,
    host: typeof second === 'string' ? second : undefined,
    backlog: typeof second === 'number' ? second : third,
  }
  if ((!pipes && options.path != null) || options.fd != null) {
    throw error('ERR_INVALID_ARG_VALUE', 'Expected a TCP listen address')
  }
  if (options.signal != null && !(options.signal instanceof AbortSignal)) {
    throw error('ERR_INVALID_ARG_TYPE', 'Expected an AbortSignal', TypeError)
  }
  if (options.path != null) {
    if (typeof options.path !== 'string') invalidArgumentType('options.path', 'of type string', options.path)
    return { path: options.path, signal: options.signal, callback }
  }
  const port = Number(options.port ?? 0)
  if (!Number.isInteger(port) || port < 0 || port > 65535 || typeof options.port === 'boolean') {
    throw error('ERR_SOCKET_BAD_PORT', 'Invalid listen port', RangeError)
  }
  const host = !options.host || options.host === 'localhost' ? '127.0.0.1' : options.host
  const backlog = Number.isInteger(options.backlog) && options.backlog > 0 ? options.backlog : 511
  return { host, port, backlog, signal: options.signal, callback }
}

export function createServerTypes(call, Socket, TLSSocket, attachSocket, reservations = [], pipes = false) {
  let prepareHandshake
  let checkServerContext
  const policies = new WeakMap()
  const tickets = new WeakMap()
  const renewable = new WeakMap()
  function checkRotation(server, policy = policies.get(server)) {
    if (server.listening && !policy?.identity && !renewable.get(server)) {
      throw error('ERR_TLS_TICKET_KEYS_UNSUPPORTED', 'The supplied server TLS context cannot be rotated')
    }
  }
  class BoundSocket {
    constructor(options = {}) {
      if (!options || typeof options !== 'object' || Array.isArray(options)) {
        throw error('ERR_INVALID_ARG_TYPE', 'Expected options', TypeError)
      }
      if (options.path != null || options.reusePort) throw error('ENOTSUP', 'Only reserved TCP sockets are available')
      const host = options.host ?? (options.ipv6Only ? '::1' : '127.0.0.1')
      if (!isIP(host)) throw error('ERR_INVALID_ARG_VALUE', 'Expected an IP address', TypeError)
      const port = Number(options.port ?? 0)
      if (typeof options.port === 'boolean' || !Number.isInteger(port) || port < 0 || port > 65535) {
        throw error('ERR_SOCKET_BAD_PORT', 'Invalid port', RangeError)
      }
      const index = reservations.findIndex(item => item.host === host && item.requestedPort === port)
      if (index < 0) throw error('EACCES', 'No authorized TCP reservation')
      const { socket } = reservations.splice(index, 1)[0]
      const { id, address, family } = socket
      reserved.set(this, { id, address: { address, family, port: socket.port } })
    }
    address() {
      return getSocket(this).address
    }
    fd() {
      // 此编号仅在会话内标识预留对象，不是 Android 文件描述符。
      return 0x40000000 - getSocket(this).id
    }
    get isPipe() {
      return false
    }
    close() {
      const { id } = consumeSocket(this)
      call('close', id).catch(() => {})
    }
    [Symbol.dispose]() {
      if (reserved.get(this) !== null) this.close()
    }
  }
  function adopt(socket, backlog) {
    const { id } = consumeSocket(socket)
    return call('adopt', id, backlog).catch(failure => {
      call('close', id).catch(() => {})
      throw failure
    })
  }
  const net = serverApi(class Server extends EventEmitter {
    #binding
    #listener
    #pipeName = null
    #closing = false
    #released = false
    #connections = new Set()
    #resource = new ResourceReference('TCPServerWrap')
    #detach
    #nextListen

    constructor(options, listener) {
      super()
      const [settings, handler] = serverOptions(options, listener)
      this.allowHalfOpen = !!settings.allowHalfOpen
      this.pauseOnConnect = !!settings.pauseOnConnect
      const { blockList } = settings
      if (blockList) {
        if (!BlockList.isBlockList(blockList)) invalidArgumentType('options.blockList', 'an net.BlockList', blockList)
        this.blockList = blockList
      }
      this.secure = false
      if (handler) this.on('connection', handler)
    }

    get listening() {
      return !!this.#listener
    }

    ref() {
      this.#resource.ref()
      return this
    }

    unref() {
      this.#resource.unref()
      return this
    }

    address() {
      // Node 记录最近一次请求的管道名，绑定失败或关闭后仍可查询。活动 TCP 地址优先。
      if (!this.#listener) return this.#pipeName
      if (this.#listener.path !== undefined) return this.#listener.path
      const { address, family, port } = this.#listener
      return { address, family, port }
    }

    getConnections(callback) {
      queueMicrotask(() => callback(null, this.#connections.size))
      return this
    }

    listen(...args) {
      if (this.#closing && !this.#nextListen) {
        const { path } = listenOptions(args.slice(), pipes && !this.secure)
        if (path !== undefined) this.#pipeName = path
        this.#nextListen = args
        return this
      }
      if (this.#binding || this.#listener || this.#closing) {
        throw error('ERR_SERVER_ALREADY_LISTEN', 'Server is already listening')
      }
      const { host, port, path, backlog, signal, callback, bound } = listenOptions(args, pipes && !this.secure)
      if (bound && this.secure) throw error('ENOTSUP', 'The reserved socket is not a TLS listener')
      if (path !== undefined) this.#pipeName = path
      if (callback) this.once('listening', callback)
      const requiresRotation = !!tickets.get(this)?.explicit && !policies.get(this)?.identity
      const binding = path !== undefined ? call('pipeListen', path)
        : bound ? adopt(bound, backlog) : call('listen', host, port, this.secure ? 'TLS' : 'TCP', backlog, requiresRotation)
      this.#binding = binding
      const abort = () => this.close()
      this.#detach = () => {
        if (callback) this.off('listening', callback)
        signal?.removeEventListener('abort', abort)
      }
      if (signal?.aborted) abort()
      else signal?.addEventListener('abort', abort, { once: true })
      binding.then(listener => {
        this.#binding = null
        if (this.#closing) {
          this.#release(listener)
          return
        }
        if (tickets.get(this)?.explicit && !policies.get(this)?.identity && !listener.renewable) {
          this.#detach()
          call('close', listener.id).catch(() => {})
          this.emit('error', error('ERR_TLS_TICKET_KEYS_UNSUPPORTED', 'The supplied server TLS context cannot be rotated'))
          return
        }
        this.#listener = listener
        if (this.secure) renewable.set(this, !!listener.renewable)
        this.#resource.start()
        this.#accept(listener)
        this.emit('listening')
      }, failure => {
        this.#binding = null
        this.#detach()
        if (this.#closing) {
          this.#release()
          return
        }
        if (path === undefined) Object.assign(failure, { syscall: 'listen', address: host, port })
        this.emit('error', failure)
      })
      return this
    }

    async #accept(listener) {
      while (this.#listener === listener) {
        let peer
        try {
          peer = await call('accept', listener.id)
        } catch (failure) {
          if (this.#listener === listener) {
            this.close()
            this.emit('error', failure)
          }
          return
        }
        if (this.#listener !== listener) {
          await call('close', peer.id)
          continue
        }
        if (this.maxConnections != null && this.#connections.size >= this.maxConnections) {
          try {
            // 本地管道没有网络端点。TCP 只报告本次已接收连接的实际地址，不向脚本交付句柄。
            if (peer.path !== undefined) this.emit('drop')
            else this.emit('drop', {
              __proto__: null,
              localAddress: peer.localAddress, localPort: peer.localPort, localFamily: peer.family,
              remoteAddress: peer.address, remotePort: peer.port, remoteFamily: peer.family,
            })
          } finally {
            await call('close', peer.id)
          }
          continue
        }
        // 地址过滤在连接数检查之后、创建套接字与 TLS 握手之前。网络对端地址缺失时拒绝，本地管道没有 IP。
        const blockList = this.blockList
        if (blockList && listener.path === undefined) {
          const family = isIP(peer.address)
          if (!family || blockList.check(peer.address, 'ipv' + family)) {
            await call('close', peer.id)
            continue
          }
        }
        const options = { allowHalfOpen: this.allowHalfOpen, highWaterMark: this.highWaterMark }
        const socket = this.secure ? new TLSSocket(options) : new Socket(options)
        socket.server = this
        attachSocket(socket, peer)
        this.#connections.add(socket)
        socket.once('close', () => {
          this.#connections.delete(socket)
          this.#drain()
        })
        if (this.secure) this.#handshake(socket)
        else this.#connected(socket)
      }
    }

    async #handshake(socket) {
      try {
        const policy = await prepareHandshake(this, socket)
        if (socket.destroyed) return
        socket.peer.tls = await call('handshake', socket.peer.id, policy)
        socket.authorized = !!policy.requestCert && !!socket.peer.tls.certificate
        socket.servername = socket.peer.tls.servername ?? socket.servername ?? false
        socket.alpnProtocol = socket.peer.tls.alpnProtocol || false
        checkServerContext(this, socket)
      } catch (failure) {
        socket.destroy()
        this.emit('tlsClientError', failure, socket)
        return
      }
      if (socket.destroyed) return
      this.#connected(socket)
    }

    #connected(socket) {
      this.emit('connection', socket)
      if (this.secure) this.emit('secureConnection', socket)
      if (!this.pauseOnConnect && !socket.destroyed) socket.read(0)
    }

    close(callback) {
      const listener = this.#listener
      if (typeof callback === 'function') {
        this.once('close', () => {
          if (listener) callback.call(this)
          else callback(error('ERR_SERVER_NOT_RUNNING', 'Server is not running.'))
        })
      }
      if (this.#closing) {
        this.#nextListen = undefined
        return this
      }
      this.#closing = true
      this.#listener = null
      this.#resource.stop()
      this.#detach?.()
      if (!this.#binding) this.#release(listener)
      return this
    }

    async [Symbol.asyncDispose]() {
      // Android 的监听操作经端口异步完成，立即释放时也必须收回正在创建的句柄。
      if (this.#binding && !this.#closing) await this.#binding
      if (this.#listener) await disposeListener(this)
    }

    [rejection](failure, event, socket) {
      if (event === 'connection') socket.destroy(failure)
      else this.emit('error', failure)
    }

    async #release(listener) {
      try {
        if (listener) await call('close', listener.id)
        else await Promise.resolve()
      } catch (failure) {
        this.emit('error', failure)
      } finally {
        this.#released = true
        this.#drain()
      }
    }

    #drain() {
      if (!this.#released || this.#connections.size) return
      this.#released = false
      this.#closing = false
      const next = this.#nextListen
      this.#nextListen = undefined
      this.emit('close')
      if (next) this.listen(...next)
    }

    _destroyConnections(filter = () => true) {
      for (const socket of this.#connections) if (filter(socket)) socket.destroy()
    }
  })

  enumerableMethods(net.Server, [
    'listen', 'listening', 'address', 'getConnections', 'close', 'ref', 'unref', Symbol.asyncDispose, rejection,
  ])

  const tls = serverApi(class Server extends net.Server {
    // 监听器复用父类的连接循环。握手策略只经本会话的私有方法传递。
    static {
      prepareHandshake = (server, socket) => server.#prepareHandshake(socket)
      checkServerContext = (server, socket) => server.#checkServerContext(socket)
    }
    #contexts = new Map()
    #alpn
    #sni
    [rejection](failure, event, socket) {
      if (event === 'secureConnection') socket.destroy(failure)
      else super[rejection](failure, event, socket)
    }

    constructor(options, listener) {
      const [settings, handler] = serverOptions(options, listener)
      if (Array.isArray(settings)) invalidArgumentType('options', 'of type object', settings)
      super(settings)
      if (settings.ALPNCallback && settings.ALPNProtocols) {
        throw error('ERR_TLS_ALPN_CALLBACK_WITH_PROTOCOLS', 'Choose either ALPNCallback or ALPNProtocols', TypeError)
      }
      if (settings.SNICallback != null && typeof settings.SNICallback !== 'function') {
        throw error('ERR_INVALID_ARG_TYPE', 'Expected an SNI callback', TypeError)
      }
      this.#alpn = settings.ALPNCallback
      this.#sni = settings.SNICallback
      this.requestCert = !!settings.requestCert
      this.secure = true
      this.setSecureContext(settings)
      if (handler) this.on('secureConnection', handler)
    }
    setSecureContext(options) {
      const policy = serverPolicy(options)
      const configured = options.ticketKeys
      const selection = new TicketKeys(configured || this.ticketKeys)
      if (selection.explicit) checkRotation(this, policy)
      if (configured) this.ticketKeys = configured
      tickets.set(this, selection)
      policies.set(this, policy)
    }
    getTicketKeys() {
      checkRotation(this)
      return tickets.get(this).get()
    }
    setTicketKeys(keys) {
      const selection = new TicketKeys()
      selection.set(keys)
      checkRotation(this)
      tickets.set(this, selection)
    }
    addContext(hostname, context) {
      if (!hostname) throw error('ERR_TLS_REQUIRED_SERVER_NAME', 'Server name required', TypeError)
      if (typeof hostname !== 'string') throw error('ERR_INVALID_ARG_TYPE', 'Invalid server name', TypeError)
      this.#contexts.set(hostname.toLowerCase(), serverPolicy(context ?? {}))
    }
    #find(hostname) {
      if (!hostname) return
      const name = hostname.toLowerCase()
      return this.#contexts.get(name) ?? this.#contexts.get('*.' + name.split('.').slice(1).join('.'))
    }
    async #prepareHandshake(socket) {
      const policy = { ...policies.get(this), requestCert: this.requestCert }
      const selection = tickets.get(this)
      policy.ticketSelector = selection.selector()
      policy.ticketConfigured = selection.explicit
      if (!this.#sni && !this.#alpn && !this.#contexts.size) return policy
      const { servername, protocols } = await call('clientHello', socket.peer.id)
      socket.servername = servername || false
      let selected = this.#find(servername)
      if (this.#sni && servername) {
        const context = await new Promise((resolve, reject) => {
          this.#sni.call(socket, servername, (failure, value) => failure ? reject(failure) : resolve(value))
        })
        if (context) selected = serverPolicy(context)
      }
      if (selected?.identity) policy.identity = selected.identity
      if (this.#alpn && protocols.length) {
        const choice = this.#alpn.call(socket, { servername: socket.servername, protocols: protocols.slice() })
        if (!protocols.includes(choice)) throw error('ERR_TLS_ALPN_CALLBACK_INVALID_RESULT', 'Unknown ALPN selection')
        policy.alpn = [choice]
      }
      applyIdentity(socket, policy)
      return policy
    }
    #checkServerContext(socket) {
      if (!this.#contexts.size || !socket.servername) return
      const context = this.#find(socket.servername)
      if (!context) return
      const version = socket.getProtocol()
      const suite = socket.getCipher()?.standardName
      if (version < context.min || version > context.max || context.ciphers && !context.ciphers.includes(suite)) {
        throw error('ERR_TLS_INVALID_PROTOCOL_VERSION', 'Negotiated TLS parameters do not match the server name policy')
      }
    }
  })
  enumerableMethods(tls.Server, ['getTicketKeys', 'setTicketKeys', 'setSecureContext', 'addContext', rejection])
  return { net: { ...net, BoundSocket }, tls }
}
