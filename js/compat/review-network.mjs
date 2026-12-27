import { readFileSync } from 'node:fs'

function review(name, module, check, types, ...args) {
  const id = 'behavior/review-' + name
  const verificationTypes = {}
  for (const [type, names] of Object.entries(types)) {
    for (const key of names) verificationTypes[module + '.' + key] = type
  }
  const apis = Object.keys(verificationTypes)
  return {
    id, filename: id + '.cjs', category: 'behavior', modules: [module],
    apis, verifiedApis: apis, verificationTypes,
    source: typeof check === 'string' ? check : 'return await (' + check.toString() + ')(require, ...' + JSON.stringify(args) + ')',
  }
}

const members = (name, keys) => keys.map(key => name + (key.startsWith('[') ? '' : '.') + key)
const inspectKey = '[Symbol.for("nodejs.util.inspect.custom")]'

// 只解析数字地址。自动选择参数在当前用例内复原，不触发 DNS 或建立连接。
function addresses(require) {
  const assert = require('node:assert/strict')
  const net = require('node:net')
  const { SocketAddress } = net
  for (const [text, type] of [
    ['192.0.2.4', 4], ['::1', 6], ['::ffff:192.0.2.1', 6], ['fe80::1%eth-0', 6],
    ['::ffff:192.0.2.01', 0], ['192.0.2.01', 0], ['::1%zone_1', 0], ['localhost', 0],
  ]) {
    assert.equal(net.isIPv4(text), type === 4)
    assert.equal(net.isIPv6(text), type === 6)
    assert.equal(net.isIP(text), type)
  }
  const original = net.getDefaultAutoSelectFamily()
  const timeout = net.getDefaultAutoSelectFamilyAttemptTimeout()
  try {
    net.setDefaultAutoSelectFamily(!original)
    assert.equal(net.getDefaultAutoSelectFamily(), !original)
    net.setDefaultAutoSelectFamilyAttemptTimeout(1)
    assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), 10)
    for (const value of [0, -1, 1.5, 0x80000000]) {
      assert.throws(() => net.setDefaultAutoSelectFamilyAttemptTimeout(value), { code: 'ERR_OUT_OF_RANGE' })
    }
    assert.throws(() => net.setDefaultAutoSelectFamily(0), { code: 'ERR_INVALID_ARG_TYPE' })
    assert.throws(() => net.setDefaultAutoSelectFamilyAttemptTimeout('50'), { code: 'ERR_INVALID_ARG_TYPE' })
    assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), 10)
  } finally {
    net.setDefaultAutoSelectFamily(original)
    net.setDefaultAutoSelectFamilyAttemptTimeout(timeout)
  }
  const value = new SocketAddress({ address: '2001:0db8::1', family: 'IPv6', port: '443', flowlabel: 123 })
  assert.equal(value.address, '2001:db8::1')
  assert.equal(value.port, 443)
  assert.equal(value.family, 'ipv6')
  assert.equal(value.flowlabel, 123)
  assert.deepEqual(value.toJSON(), { address: '2001:db8::1', port: 443, family: 'ipv6', flowlabel: 123 })
  assert.equal(SocketAddress.isSocketAddress(value), true)
  assert.equal(SocketAddress.isSocketAddress(Object.create(SocketAddress.prototype)), false)
  assert.equal(SocketAddress.parse('[::1]:8080').port, 8080)
  assert.equal(SocketAddress.parse('localhost'), undefined)
  assert.throws(() => SocketAddress.parse(null), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => new SocketAddress({ port: -1 }), { code: 'ERR_SOCKET_BAD_PORT' })
  assert.throws(() => new SocketAddress({ family: 'bad' }), { code: 'ERR_INVALID_ARG_VALUE' })
  const custom = Symbol.for('nodejs.util.inspect.custom')
  assert.equal(value[custom](2, { breakLength: 300 }), "SocketAddress { address: '2001:db8::1', port: 443, family: 'ipv6', flowlabel: 123 }")
  return 'ok'
}

function blockList(require) {
  const assert = require('node:assert/strict')
  const { BlockList, SocketAddress } = require('node:net')
  const list = new BlockList()
  assert.equal(BlockList.isBlockList(list), true)
  assert.equal(BlockList.isBlockList(Object.create(BlockList.prototype)), false)
  const item = new SocketAddress({ address: '192.0.2.1' })
  list.addAddress(item)
  list.addAddresses(['192.0.2.2', '192.0.2.3'])
  list.addRange('198.51.100.2', '198.51.100.5')
  list.addSubnet('2001:db8::', 32, 'ipv6')
  list.addCIDR('203.0.113.0/24')
  assert.equal(list.size, 6)
  assert.equal(list.check(item), true)
  assert.equal(list.check('::ffff:192.0.2.1', 'ipv6'), true)
  assert.equal(list.check('198.51.100.5'), true)
  assert.equal(list.check('198.51.100.6'), false)
  assert.equal(list.check('2001:db8:1::1', 'ipv6'), true)
  assert.equal(list.check('203.0.113.10'), true)
  const rules = list.toJSON()
  assert.deepEqual(list.rules, rules)
  assert.ok(rules.includes('Subnet: IPv6 2001:db8::/32'))
  list.removeAddress(item)
  list.removeRange('198.51.100.2', '198.51.100.5')
  list.removeSubnet('2001:db8::', 32, 'ipv6')
  list.removeCIDR('203.0.113.0/24')
  assert.equal(list.size, 2)
  assert.equal(list.check(item), false)
  list.clear()
  assert.equal(list[Symbol.for('nodejs.util.inspect.custom')](2, {}), 'BlockList { rules: [] }')
  list.fromJSON(JSON.stringify(rules))
  assert.deepEqual(list.rules.sort(), rules.sort())
  list.clear()
  assert.throws(() => list.addAddresses([item, 1]), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => list.addAddresses([], 1), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => list.addCIDRs(['192.0.2.0/24', 'invalid']), { code: 'ERR_INVALID_ARG_VALUE' })
  assert.throws(() => list.addSubnet('192.0.2.0', 33), { code: 'ERR_OUT_OF_RANGE' })
  assert.equal(list.size, 0)
  assert.equal(Object.isFrozen(BlockList.PRIVATE_RANGES), true)
  list.addCIDRs(BlockList.PRIVATE_RANGES)
  assert.equal(list.check('127.0.0.1'), true)
  assert.equal(list.check('::1', 'ipv6'), true)
  assert.equal(list.check('192.0.2.1'), false)
  return 'ok'
}

// 每个构造器独立实例化。自定义事件不模拟 connect、secureConnect 或其他网络状态。
async function events(require, module, name) {
  const assert = require('node:assert/strict')
  const core = require('node:events')
  const Type = require(module)[name]
  const instance = new Type()
  try {
    assert.ok(instance instanceof Type.EventEmitter)
    for (const key of ['usingDomains', 'captureRejections', 'captureRejectionSymbol', 'errorMonitor',
      'kMaxEventTargetListeners', 'kMaxEventTargetListenersWarned', 'defaultMaxListeners']) {
      assert.equal(Type[key], core[key])
    }
    Type.init.call(instance)
    assert.equal(instance.getMaxListeners(), Type.defaultMaxListeners)
    instance.setMaxListeners(12)
    assert.equal(Type.getMaxListeners(instance), 12)
    Type.setMaxListeners(14, instance)
    assert.equal(instance.getMaxListeners(), 14)
    const resource = new Type.EventEmitterAsyncResource({ name: 'SocketObservation' })
    const log = []
    resource.on('record', message => log.push(message))
    const listener = label => value => resource.emit('record', label + value)
    const first = listener('first')
    const second = listener('second')
    const normal = listener('normal')
    const last = listener('last')
    const extra = listener('extra')
    const event = Symbol('observation')
    assert.equal(instance.addListener(event, normal), instance)
    assert.equal(instance.on(event, extra), instance)
    assert.equal(instance.prependListener(event, second), instance)
    assert.equal(instance.once(event, last), instance)
    assert.equal(instance.prependOnceListener(event, first), instance)
    assert.equal(instance.listenerCount(event), 5)
    assert.equal(Type.listenerCount(instance, event), 5)
    assert.ok(instance.eventNames().includes(event))
    assert.deepEqual(instance.listeners(event), [first, second, normal, extra, last])
    assert.deepEqual(Type.getEventListeners(instance, event), instance.listeners(event))
    assert.equal(instance.rawListeners(event)[0].listener, first)
    const once = Type.once(instance, event)
    const stream = Type.on(instance, event)
    try {
      assert.equal(instance.emit(event, 1), true)
      assert.deepEqual(await once, [1])
      assert.deepEqual((await stream.next()).value, [1])
      assert.deepEqual(log, ['first1', 'second1', 'normal1', 'extra1', 'last1'])
      assert.equal(instance.off(event, normal), instance)
      assert.equal(instance.removeListener(event, extra), instance)
      instance.emit(event, 2)
      assert.equal(log.at(-1), 'second2')
    } finally {
      await stream.return()
      resource.emitDestroy()
    }
    assert.equal(instance.removeAllListeners(event), instance)
    assert.equal(instance.emit(event), false)
    const controller = new AbortController()
    let aborted = 0
    const registration = Type.addAbortListener(controller.signal, () => aborted++)
    controller.abort()
    registration[Symbol.dispose]()
    assert.equal(aborted, 1)
    assert.throws(() => instance.on(event, null), { code: 'ERR_INVALID_ARG_TYPE' })
    return 'ok'
  } finally {
    if (name !== 'Server') instance.destroy()
  }
}

const sockets = [['node:net', 'Socket'], ['node:net', 'Stream'], ['node:tls', 'TLSSocket']]
const servers = [['node:net', 'Server'], ['node:tls', 'Server']]
const label = (module, name) => module.slice(5) + '-' + name.toLowerCase()

function eventCases() {
  return [...sockets, ...servers].map(([module, name]) => {
    const prototype = name + '.prototype'
    return review(label(module, name) + '-events', module, events, {
      constructor: [name, name + '.EventEmitterAsyncResource'],
      getter: members(name, ['captureRejections', 'defaultMaxListeners']),
      value: members(name, ['EventEmitter', 'usingDomains', 'captureRejectionSymbol', 'errorMonitor',
        'kMaxEventTargetListeners', 'kMaxEventTargetListenersWarned']),
      call: [
        ...members(name, ['getEventListeners', 'getMaxListeners', 'listenerCount', 'setMaxListeners', 'init']),
        ...members(prototype, ['getMaxListeners', 'setMaxListeners', 'removeListener', 'off', 'removeAllListeners',
          'listeners', 'rawListeners', 'listenerCount', 'eventNames']),
      ],
      event: [
        ...members(name, ['on', 'once', 'addAbortListener']),
        ...members(prototype, ['emit', 'addListener', 'on', 'prependListener', 'once', 'prependOnceListener']),
      ],
    }, module, name)
  })
}

// 只检查本地队列与尚未连接的状态。写入停留在 cork 缓冲区，销毁时直接丢弃，不依赖对端。
async function socketState(require, module, name) {
  const assert = require('node:assert/strict')
  const Type = require(module)[name]
  const socket = new Type()
  const encrypted = name === 'TLSSocket'
  try {
    assert.equal(socket.pending, true)
    assert.equal(socket.readyState, encrypted ? 'opening' : 'open')
    assert.equal(socket.bufferSize, encrypted ? 0 : undefined)
    assert.deepEqual(socket.address(), {})
    assert.equal(socket.bytesRead, 0)
    assert.equal(socket.bytesWritten, 0)
    for (const key of ['remoteAddress', 'remoteFamily', 'remotePort', 'localAddress', 'localFamily', 'localPort']) {
      assert.equal(socket[key], undefined)
    }
    assert.equal(socket.ref().unref(), socket)
    assert.equal(socket.setNoDelay(true), socket)
    assert.equal(socket.setKeepAlive(true, 1000), socket)
    assert.equal(socket.setTypeOfService(42), socket)
    assert.equal(socket.getTypeOfService(), 42)
    assert.throws(() => socket.setTypeOfService(256), { code: 'ERR_OUT_OF_RANGE' })
    assert.throws(() => socket.setTypeOfService(NaN), { code: 'ERR_INVALID_ARG_TYPE' })
    assert.throws(() => socket.setTimeout('5'), { code: 'ERR_INVALID_ARG_TYPE' })
    assert.throws(() => socket.setTimeout(-1), { code: 'ERR_OUT_OF_RANGE' })
    assert.throws(() => socket.setTimeout(0, null), { code: 'ERR_INVALID_ARG_TYPE' })
    assert.equal(socket.setTimeout(0), socket)
    for (const key of ['readable', 'writable']) assert.equal(socket[key], true)
    for (const key of ['readableDidRead', 'readableAborted', 'readableObjectMode', 'readableEnded', 'writableObjectMode',
      'writableFinished', 'writableEnded', 'writableNeedDrain', 'destroyed', 'closed']) assert.equal(socket[key], false)
    for (const key of ['readableHighWaterMark', 'writableHighWaterMark']) assert.equal(socket[key], 65536)
    assert.equal(socket.errored, null)
    assert.equal(socket.readableFlowing, null)
    assert.equal(socket.readableEncoding, null)
    assert.equal(socket.readableLength, 0)
    assert.equal(socket.readableBuffer.length, 0)
    assert.equal(socket.writableLength, 0)
    assert.equal(socket.writableBuffer.length, 0)
    assert.equal(socket.setDefaultEncoding('utf8'), socket)
    assert.equal(socket.cork(), undefined)
    assert.equal(socket.writableCorked, 1)
    assert.equal(socket.uncork(), undefined)
    assert.equal(socket.writableCorked, 0)
    socket.cork()
    assert.equal(socket.write('雪'), true)
    assert.equal(socket.writableLength, 1)
    assert.equal(socket.writableBuffer.length, 1)
    assert.equal(socket.writableBuffer[0].chunk, '雪')
    assert.equal(socket.bytesWritten, 3)
    assert.equal(socket.setEncoding('utf8'), socket)
    assert.equal(socket.readableEncoding, 'utf8')
    assert.equal(socket.pause(), socket)
    assert.equal(socket.isPaused(), true)
    assert.equal(socket.push(Buffer.from('b')), true)
    assert.equal(socket.unshift('a'), true)
    assert.equal(socket.read(2), 'ab')
    assert.equal(socket.readableDidRead, true)
    assert.equal(socket.resume(), socket)
    assert.equal(socket.isPaused(), false)
    assert.throws(() => socket[Symbol.for('Stream.toAsyncStreamable')](), { code: 'ERR_STREAM_ITER_MISSING_FLAG' })
  } finally {
    socket.destroy()
  }
  assert.equal(socket.destroyed, true)
  assert.equal(socket.readyState, 'closed')
  assert.equal(socket.setTimeout(-1), socket)
  return 'ok'
}

// 所有参数都在建立连接前由公开接口拒绝。无连接成功的证据。
function invalidConnection(require, module, name) {
  const assert = require('node:assert/strict')
  const api = require(module)
  const Type = api[name]
  const opens = [options => {
    const socket = new Type()
    try {
      socket.connect(options)
    } finally {
      socket.destroy()
    }
  }]
  if (name !== 'Stream') opens.push(options => api.connect(options))
  if (name === 'Socket') opens.push(options => api.createConnection(options))
  for (const open of opens) {
    assert.throws(() => open({}), { code: 'ERR_MISSING_ARGS' })
    assert.throws(() => open({ host: '127.0.0.1', port: 65536 }), {
      code: 'ERR_SOCKET_BAD_PORT', message: 'Port should be >= 0 and < 65536. Received type number (65536).',
    })
    assert.throws(() => open({ host: '127.0.0.1', port: null }), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  return 'ok'
}

function stateCases() {
  return sockets.flatMap(([module, name]) => {
    const prototype = name + '.prototype'
    return [
      review(label(module, name) + '-state', module, socketState, {
        getter: members(prototype, [
          'pending', 'readyState', 'bufferSize', 'bytesRead', 'bytesWritten', 'remoteAddress', 'remoteFamily', 'remotePort',
          'localAddress', 'localFamily', 'localPort', 'readable', 'writable', 'readableDidRead', 'readableAborted',
          'readableObjectMode', 'readableEnded', 'writableObjectMode', 'writableFinished', 'writableEnded',
          'writableNeedDrain', 'destroyed', 'closed', 'readableHighWaterMark', 'writableHighWaterMark', 'errored',
          'readableFlowing', 'readableEncoding', 'readableLength', 'readableBuffer', 'writableLength', 'writableBuffer', 'writableCorked',
        ]),
        call: members(prototype, ['address', 'ref', 'unref', 'setNoDelay', 'setKeepAlive', 'setTypeOfService', 'getTypeOfService',
          'setTimeout', 'setDefaultEncoding', 'cork', 'uncork', 'write', 'setEncoding', 'pause', 'isPaused', 'push', 'unshift',
          'read', 'resume', 'destroy']),
        error: [prototype + '[Symbol.for("Stream.toAsyncStreamable")]'],
      }, module, name),
      review(label(module, name) + '-invalid-connection', module, invalidConnection, {
        error: [prototype + '.connect', ...(name === 'Stream' ? [] : ['connect']), ...(name === 'Socket' ? ['createConnection'] : [])],
      }, module, name),
    ]
  })
}

// 只使用四个新预留的 IPv4 回环端口。fd() 在目标端是会话内编号，只检查可用期，不作系统描述符使用。
async function boundSocket(require) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const net = require('node:net')
  const reserve = () => new net.BoundSocket({ host: '127.0.0.1', port: 0 })
  const consumed = { code: 'ERR_SOCKET_HANDLE_ADOPTED' }
  for (const close of ['close', Symbol.dispose]) {
    const item = reserve()
    try {
      assert.equal(item.isPipe, false)
      assert.ok(Number.isInteger(item.fd()) && item.fd() >= 0)
      assert.equal(item.address().address, '127.0.0.1')
    } finally {
      item[close]()
    }
    assert.throws(() => item.address(), consumed)
    assert.throws(() => item.fd(), consumed)
    assert.equal(item[Symbol.dispose](), undefined)
    assert.throws(() => item.close(), consumed)
  }
  // 预留句柄已经生效，但未发起连接。这里验证释放行为，不推断对端收到 TCP 重置。
  for (const Type of [net.Socket, net.Stream]) {
    const local = reserve()
    const expected = local.address()
    const client = new Type({ handle: local })
    try {
      assert.deepEqual(client.address(), expected)
      assert.equal(client.pending, false)
      assert.throws(() => local.close(), consumed)
      assert.equal(local[Symbol.dispose](), undefined)
      const closed = once(client, 'close')
      assert.equal(client.resetAndDestroy(), client)
      await closed
      assert.equal(client.destroyed, true)
    } finally {
      client.destroy()
    }
  }
  return 'ok'
}

async function loopbackListener(require) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const server = require('node:net').createServer()
  const listening = once(server, 'listening')
  assert.equal(server.listen(0, '127.0.0.1'), server)
  try {
    await listening
    assert.equal(server.listening, true)
    const address = server.address()
    assert.equal(address.address, '127.0.0.1')
    assert.equal(address.family, 'IPv4')
    assert.ok(address.port > 0)
    assert.throws(() => server.listen(0, '127.0.0.1'), { code: 'ERR_SERVER_ALREADY_LISTEN' })
  } finally {
    await server[Symbol.asyncDispose]()
  }
  assert.equal(server.listening, false)
  return 'ok'
}

// 未监听的服务器可查询连接数，close 通过回调说明状态，异步释放保持幂等。
async function serverState(require, module) {
  const assert = require('node:assert/strict')
  const server = require(module).createServer()
  assert.equal(server.listening, false)
  assert.equal(server.address(), null)
  assert.equal(server.unref().ref(), server)
  let returned = false
  const count = new Promise((resolve, reject) => {
    const result = server.getConnections((error, n) => {
      if (!returned) reject(Error('Synchronous getConnections callback'))
      else if (error) reject(error)
      else resolve(n)
    })
    assert.equal(result, server)
    returned = true
  })
  assert.equal(await count, 0)
  assert.throws(() => server.listen(-1, '127.0.0.1'), { code: 'ERR_SOCKET_BAD_PORT' })
  const reason = Error('unhandled')
  let observed
  server.once('error', error => { observed = error })
  server[Symbol.for('nodejs.rejection')](reason, 'custom')
  assert.equal(observed, reason)
  const result = await new Promise(resolve => assert.equal(server.close(resolve), server))
  assert.equal(result.code, 'ERR_SERVER_NOT_RUNNING')
  assert.equal(await server[Symbol.asyncDispose](), undefined)
  return 'ok'
}

function serverCases() {
  const reservation = review('bound-socket', 'node:net', boundSocket, {
    constructor: ['BoundSocket'], getter: ['BoundSocket.prototype.isPipe'],
    call: [...members('BoundSocket.prototype', ['fd', 'address', 'close', '[Symbol.dispose]']),
      'Socket.prototype.resetAndDestroy', 'Stream.prototype.resetAndDestroy'],
  })
  const id = 'integration/review-bound-socket'
  const listener = review('net-listener', 'node:net', loopbackListener, { call: ['Server.prototype.listen'] })
  return [
    { ...reservation, id, filename: id + '.cjs', category: 'integration', mode: 'bound-socket' },
    { ...listener, mode: 'loopback' },
    ...servers.map(([module]) => review(module.slice(5) + '-server-state', module, serverState, {
      call: ['createServer', ...members('Server.prototype', ['address', 'getConnections', 'close', 'unref', 'ref',
        '[Symbol.asyncDispose]', '[Symbol.for("nodejs.rejection")]'])],
      getter: ['Server.prototype.listening'],
      error: ['Server.prototype.listen'],
    }, module)),
  ]
}

// 只观察本地配置及握手前的公开返回值。48 字节值留在会话中，不输出内容或假定可跨进程复用。
function secureState(require) {
  const assert = require('node:assert/strict')
  const tls = require('node:tls')
  assert.equal(tls.DEFAULT_MIN_VERSION, 'TLSv1.2')
  assert.ok(['TLSv1.2', 'TLSv1.3'].includes(tls.DEFAULT_MAX_VERSION))
  assert.ok(Array.isArray(tls.getCiphers()))
  assert.ok(tls.getCiphers().every(name => typeof name === 'string' && name.length > 0))
  const context = new tls.SecureContext()
  assert.ok(context instanceof tls.SecureContext)
  const server = tls.createServer()
  const keys = server.getTicketKeys()
  assert.ok(Buffer.isBuffer(keys) && keys.length === 48)
  assert.equal(server.setTicketKeys(keys), undefined)
  assert.ok(server.getTicketKeys().equals(keys))
  const socket = new tls.TLSSocket()
  try {
    assert.equal(socket.getProtocol(), tls.DEFAULT_MAX_VERSION)
    assert.deepEqual(socket.getPeerCertificate(), {})
    assert.deepEqual(socket.getCertificate(), {})
    assert.equal(socket.getX509Certificate(), undefined)
    assert.equal(socket.getPeerX509Certificate(), undefined)
    assert.equal(socket.getFinished(), undefined)
    assert.equal(socket.getPeerFinished(), undefined)
  } finally {
    socket.destroy()
  }
  assert.equal(socket.getFinished(), null)
  assert.equal(socket.getPeerFinished(), null)
  return 'ok'
}

// 两端复用已授权的本机 TLS 监听器与一次性信任配置，仅观察公共连接入口和握手状态。
async function secureConnection(require) {
  const assert = require('node:assert/strict')
  const tls = require('node:tls')
  const { once } = require('node:events')
  const version = 'TLSv1.2'
  const server = typeof globalThis.host?.tlsFinishedPort === 'function'
    ? { port: await host.tlsFinishedPort(), peerState: host.tlsFinishedState }
    : await (await import('./tls-finished.mjs')).localServer(version)
  const prototype = tls.TLSSocket.prototype
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'connect')
  const connect = prototype.connect
  let client
  let receiver
  try {
    // 真实调用并立即恢复原方法。仅在确认公开工厂调用了同一连接实例的原型方法后才计入证据。
    prototype.connect = function (...args) {
      receiver = this
      return Reflect.apply(connect, this, args)
    }
    try {
      client = tls.connect({
        host: '127.0.0.1', port: server.port, ...server.options, minVersion: version, maxVersion: version,
      })
    } finally {
      if (descriptor) Object.defineProperty(prototype, 'connect', descriptor)
      else delete prototype.connect
    }
    assert.equal(receiver, client)
    await once(client, 'secureConnect')
    assert.equal(client.authorized, true)
    assert.equal(client.getProtocol(), version)
    assert.equal(client.remotePort, server.port)
    // 两端的临时证书和协商套件由各自的提供程序选择。仅比较同一连接的公开状态，不输出证书。
    const cipher = client.getCipher()
    assert.ok(typeof cipher?.name === 'string' && cipher.name.length > 0)
    assert.ok(cipher.standardName.startsWith('TLS_'))
    assert.ok(typeof cipher.version === 'string' && cipher.version.length > 0)
    const peer = client.getPeerCertificate()
    const x509 = client.getPeerX509Certificate()
    assert.ok(typeof peer.subject.CN === 'string' && peer.subject.CN.length > 0)
    assert.ok(x509.subject.includes('CN=' + peer.subject.CN))
    // 这是单向认证，客户端没有提供本地证书，也没有传入恢复会话。
    assert.ok(Object.keys(client.getCertificate()).length === 0)
    assert.ok(client.getX509Certificate() === undefined)
    assert.equal(client.isSessionReused(), false)
    await server.peerState()
    return 'ok'
  } finally {
    client?.destroy()
    server.close?.()
  }
}

function secureCases() {
  const contract = readFileSync(new URL('../test/contracts/parity-tls.js', import.meta.url), 'utf8')
  const id = 'integration/review-tls-connect'
  const dial = review('tls-connect', 'node:tls', secureConnection, {
    call: ['connect', 'Server.prototype.listen', ...members('TLSSocket.prototype', [
      'connect', 'getProtocol', 'getCipher', 'getPeerCertificate', 'getPeerX509Certificate',
      'getCertificate', 'getX509Certificate', 'isSessionReused',
    ])],
    getter: ['TLSSocket.prototype.remotePort'],
  })
  return [
    { ...dial, id, filename: id + '.cjs', category: 'integration', mode: 'tls-loopback' },
    review('tls-settings', 'node:tls', contract + "\nreturn 'ok'", {
      value: ['CLIENT_RENEG_LIMIT', 'CLIENT_RENEG_WINDOW', 'DEFAULT_ECDH_CURVE', 'DEFAULT_CIPHERS'],
      getter: ['rootCertificates'],
      call: ['createSecureContext', 'getCertificateCompressionAlgorithms', 'getCACertificates', 'setDefaultCACertificates',
        'checkServerIdentity', 'convertALPNProtocols', 'Server.prototype.addContext', 'Server.prototype.setSecureContext',
        ...members('TLSSocket.prototype', ['setSession', 'getSession', 'getEphemeralKeyInfo', 'getTLSTicket', 'getCipher',
          'enableTrace', 'setKeyCert', 'isSessionReused', 'getSharedSigalgs', 'setServername', 'setMaxSendFragment', 'disableRenegotiation'])],
      error: members('TLSSocket.prototype', ['renegotiate', 'exportKeyingMaterial']),
    }),
    review('tls-before-handshake', 'node:tls', secureState, {
      constructor: ['SecureContext'], value: ['DEFAULT_MIN_VERSION', 'DEFAULT_MAX_VERSION'],
      call: ['getCiphers', 'Server.prototype.getTicketKeys', 'Server.prototype.setTicketKeys',
        ...members('TLSSocket.prototype', ['getProtocol', 'getPeerCertificate', 'getCertificate', 'getX509Certificate',
          'getPeerX509Certificate', 'getFinished', 'getPeerFinished'])],
    }),
  ]
}

// 针对各构造器继承的静态工具，使用真实双工流、Web 流和内存管道逐一核对。
async function streamFactories(require, module, name) {
  const assert = require('node:assert/strict')
  const Type = require(module)[name]
  const { once } = require('node:events')
  const original = Type.getDefaultHighWaterMark(true)
  try {
    Type.setDefaultHighWaterMark(true, 7)
    assert.equal(Type.getDefaultHighWaterMark(true), 7)
  } finally {
    Type.setDefaultHighWaterMark(true, original)
  }
  assert.equal(Type.promises, require('node:stream/promises'))
  const base = new Type.Stream()
  const ready = once(base, 'ready')
  base.emit('ready', 'ok')
  assert.deepEqual(await ready, ['ok'])
  const legacy = new Type.PassThrough({ objectMode: true })
  const wrapped = Type.wrap(legacy)
  legacy.end('wrapped')
  assert.deepEqual(await wrapped.toArray(), ['wrapped'])
  const input = new Type.Readable({ read() { this.push('x'); this.push(null) } })
  const state = new Type.ReadableState({ objectMode: true, highWaterMark: 5 }, input)
  assert.equal(state.highWaterMark, 5)
  assert.equal(state.objectMode, true)
  assert.equal(Type.isReadable(input), true)
  assert.equal(Type.isDisturbed(input), false)
  const upper = new Type.Transform({
    transform(chunk, encoding, done) { done(null, String(chunk).toUpperCase()) },
  })
  const parts = []
  const output = new Type.Writable({
    write(chunk, encoding, done) {
      parts.push(chunk)
      done()
    },
  })
  assert.equal(Type.isWritable(output), true)
  const complete = new Promise((resolve, reject) => Type.finished(output, error => error ? reject(error) : resolve()))
  await new Promise((resolve, reject) => Type.pipeline(input, upper, output, error => error ? reject(error) : resolve()))
  await complete
  assert.equal(Buffer.concat(parts).toString(), 'X')
  assert.equal(Type.isDisturbed(input), true)
  const duplex = new Type.Duplex({ read() {}, write(chunk, encoding, done) { done() } })
  const controller = new AbortController()
  assert.equal(Type.addAbortSignal(controller.signal, duplex), duplex)
  const abort = once(duplex, 'error')
  controller.abort()
  assert.equal((await abort)[0].code, 'ABORT_ERR')
  assert.equal(Type.isErrored(duplex), true)
  assert.equal(Type.isDestroyed(duplex), true)
  const ended = new Type.PassThrough()
  const failure = once(ended, 'error')
  const reason = Error('closed')
  Type.destroy(ended, reason)
  assert.equal((await failure)[0], reason)
  assert.equal(ended.destroyed, true)
  assert.deepEqual(await Type.from(['first', 'second']).toArray(), ['first', 'second'])
  const [a, b] = Type.duplexPair()
  try {
    const received = once(b, 'data')
    a.write('pair')
    assert.equal(String((await received)[0]), 'pair')
  } finally {
    a.destroy()
    b.destroy()
  }
  const chain = Type.compose(new Type.PassThrough(), new Type.PassThrough())
  const result = once(chain, 'data')
  chain.end('flow')
  assert.equal(String((await result)[0]), 'flow')
  const roundTrip = Type.fromWeb(Type.toWeb(new Type.PassThrough()))
  const response = once(roundTrip, 'data')
  const closed = once(roundTrip, 'end')
  roundTrip.end('web')
  assert.equal(String((await response)[0]), 'web')
  await closed
  return 'ok'
}

// 使用外部 push 的本地字节片段测试各个 Socket 的真实读端，禁用任何出站连接。
async function socketReaders(require, module, name) {
  const assert = require('node:assert/strict')
  const Type = require(module)[name]
  const active = []
  function source() {
    const socket = new Type()
    active.push(socket)
    socket.push(Buffer.from('a'))
    socket.push(null)
    return socket
  }
  try {
    assert.deepEqual(await source().map(String).toArray(), ['a'])
    assert.deepEqual(await source().filter(() => false).toArray(), [])
    assert.deepEqual(await source().flatMap(x => [String(x), 'b']).toArray(), ['a', 'b'])
    assert.deepEqual(await source().take(1).toArray(), [Buffer.from('a')])
    assert.deepEqual(await source().drop(1).toArray(), [])
    assert.deepEqual(await source().toArray(), [Buffer.from('a')])
    assert.equal(await source().every(chunk => chunk.length === 1), true)
    assert.equal(await source().some(chunk => chunk.length === 2), false)
    assert.equal(String(await source().find(chunk => chunk.length)), 'a')
    assert.equal(await source().reduce((text, chunk) => text + chunk, 'prefix'), 'prefixa')
    const visit = []
    await source().forEach(x => visit.push(String(x)))
    assert.deepEqual(visit, ['a'])
    for (const key of ['iterator', Symbol.asyncIterator]) {
      const iterator = source()[key]()
      assert.equal(String((await iterator.next()).value), 'a')
      assert.equal((await iterator.next()).done, true)
    }
    const joined = source().compose(async function* (chunks) {
      for await (const chunk of chunks) yield String(chunk).toUpperCase()
    })
    assert.deepEqual(await joined.toArray(), ['A'])
    const socket = new Type()
    active.push(socket)
    const destination = new Type.PassThrough()
    const received = Type.once(destination, 'data')
    assert.equal(socket.pipe(destination), destination)
    socket.push(Buffer.from('piped'))
    assert.equal(String((await received)[0]), 'piped')
    assert.equal(socket.unpipe(destination), socket)
    destination.destroy()
    const original = new Type.PassThrough()
    const receiver = new Type()
    active.push(receiver)
    assert.equal(receiver.wrap(original), receiver)
    const forwarded = Type.once(receiver, 'data')
    original.end('wrapped')
    assert.equal(String((await forwarded)[0]), 'wrapped')
    return 'ok'
  } finally {
    for (const socket of active) socket.destroy()
  }
}

async function socketClosure(require, module, name) {
  const assert = require('node:assert/strict')
  const Type = require(module)[name]
  const { once } = require('node:events')
  const encrypted = name === 'TLSSocket'
  for (const action of ['end', 'destroySoon']) {
    const socket = new Type()
    try {
      assert.equal(socket[action](), action === 'end' ? socket : undefined)
      assert.equal(socket.writableEnded, true)
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(socket.writableFinished, !encrypted)
      assert.equal(socket.destroyed, !encrypted && action === 'destroySoon')
    } finally {
      socket.destroy()
    }
  }
  const reset = new Type()
  try {
    if (encrypted) assert.throws(() => reset.resetAndDestroy(), { code: 'ERR_INVALID_HANDLE_TYPE' })
    else {
      const error = once(reset, 'error')
      assert.equal(reset.resetAndDestroy(), reset)
      assert.equal((await error)[0].code, 'ERR_SOCKET_CLOSED')
    }
  } finally {
    reset.destroy()
  }
  const rejection = new Type()
  const caught = once(rejection, 'error')
  const reason = Error('rejected')
  rejection[Symbol.for('nodejs.rejection')](reason, 'custom')
  assert.equal((await caught)[0], reason)
  assert.equal(rejection.destroyed, true)
  const released = new Type()
  await released[Symbol.asyncDispose]()
  assert.equal(released.destroyed, true)
  return 'ok'
}

function streamCases() {
  return sockets.flatMap(([module, name]) => {
    const prefix = label(module, name)
    const prototype = name + '.prototype'
    return [
      review(prefix + '-streams', module, streamFactories, {
        constructor: members(name, ['Readable', 'Writable', 'Transform', 'Duplex', 'PassThrough', 'Stream', 'ReadableState']),
        call: members(name, ['fromWeb', 'toWeb', 'from', 'wrap', 'isDestroyed', 'isDisturbed', 'isErrored',
          'isReadable', 'isWritable', 'duplexPair', 'pipeline', 'addAbortSignal', 'finished', 'destroy', 'compose',
          'getDefaultHighWaterMark', 'setDefaultHighWaterMark']),
        getter: [name + '.promises'],
      }, module, name),
      review(prefix + '-readers', module, socketReaders, {
        call: members(prototype, ['compose', 'drop', 'filter', 'flatMap', 'map', 'take', 'every', 'forEach', 'reduce',
          'toArray', 'some', 'find', 'iterator', '[Symbol.asyncIterator]', 'pipe', 'unpipe', 'wrap']),
      }, module, name),
      review(prefix + '-close', module, socketClosure, {
        call: members(prototype, ['end', 'destroySoon', '[Symbol.for("nodejs.rejection")]', '[Symbol.asyncDispose]']),
        error: [prototype + '.resetAndDestroy'],
      }, module, name),
    ]
  })
}

export function networkReviewCases() {
  return [
    ...eventCases(),
    ...stateCases(),
    ...serverCases(),
    ...secureCases(),
    ...streamCases(),
    review('net-addresses', 'node:net', addresses, {
      constructor: ['SocketAddress'],
      getter: members('SocketAddress.prototype', ['address', 'port', 'family', 'flowlabel']),
      call: ['isIP', 'isIPv4', 'isIPv6', 'getDefaultAutoSelectFamily', 'setDefaultAutoSelectFamily',
        'getDefaultAutoSelectFamilyAttemptTimeout', 'setDefaultAutoSelectFamilyAttemptTimeout',
        'SocketAddress.parse', 'SocketAddress.isSocketAddress', ...members('SocketAddress.prototype', ['toJSON', inspectKey])],
    }),
    review('net-block-list', 'node:net', blockList, {
      constructor: ['BlockList'], value: ['BlockList.PRIVATE_RANGES'],
      getter: ['BlockList.prototype.size', 'BlockList.prototype.rules'],
      call: ['BlockList.isBlockList', ...members('BlockList.prototype', [
        'addAddress', 'addAddresses', 'addRange', 'addSubnet', 'addCIDR', 'addCIDRs',
        'removeAddress', 'removeRange', 'removeSubnet', 'removeCIDR', 'check', 'clear', 'toJSON', 'fromJSON', inspectKey,
      ])],
    }),
  ]
}
