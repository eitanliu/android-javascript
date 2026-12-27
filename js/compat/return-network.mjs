// 相同字段在不同接收者上分别读取，避免把一个对象的观察归给另一个对象。
const pool = 'freeSockets maxFreeSockets maxSockets maxTotalSockets requests sockets'
const limits = 'headersTimeout keepAliveTimeout keepAliveTimeoutBuffer maxHeadersCount requestTimeout timeout'
const outgoing = 'finished sendDate strictContentLength'
const connection = 'connecting server timeout'

export const networkFamilies = {
  'http-fields': [
    ['node:http.Agent', 'new http.Agent()，无连接', pool],
    ['node:https.Agent', 'new https.Agent()，无连接', pool],
    ['node:http.Server', 'http.createServer()，未监听', limits + ' maxRequestsPerSocket'],
    ['node:https.Server', 'https.createServer()，未监听', limits],
    ['node:http.ClientRequest', 'http.request()，自定义连接器尚未交付', outgoing + ' aborted destroyed host maxHeadersCount method protocol reusedSocket'],
    ['node:http.IncomingMessage', 'new http.IncomingMessage(socket)，解析前', 'aborted complete httpVersion method rawHeaders rawTrailers socket statusCode statusMessage url'],
    ['node:http.ServerResponse', 'new http.ServerResponse(req)，发送前', outgoing + ' req'],
  ],
  'connection-limit': [
    ['node:net.Server', 'net.createServer()，会话内管道，先拒绝再恢复接收，未启用集群', 'dropMaxConnection maxConnections'],
  ],
  connections: [
    ['node:tls.TLSSocket', 'new tls.TLSSocket()，握手前，已设置超时', connection + ' alpnProtocol authorizationError authorized encrypted servername'],
  ],
  'tcp-family': [
    ['node:net.Socket', 'new net.Socket()，设置超时后通过自定义 lookup 依次尝试两个本机会话地址', connection + ' autoSelectFamilyAttemptedAddresses'],
  ],
  terminal: [
    ['node:tty.ReadStream', 'new tty.ReadStream(slave)，当前会话专用伪终端', 'isRaw isTTY rawMode'],
    ['node:tty.WriteStream', 'new tty.WriteStream(master)，当前会话专用伪终端', 'columns rows'],
  ],
}

async function httpFields(require, capture) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const http = require('node:http')
  const https = require('node:https')
  for (const api of [http, https]) {
    const name = api === http ? 'node:http.' : 'node:https.'
    const agent = new api.Agent()
    try {
      const mark = capture(name + 'Agent', agent)
      for (const key of ['freeSockets', 'requests', 'sockets']) {
        assert.equal(Object.getPrototypeOf(agent[key]), null)
        assert.deepEqual(Object.keys(agent[key]), [])
        mark(key)
      }
      assert.equal(agent.maxFreeSockets, 256)
      assert.equal(agent.maxSockets, Infinity)
      assert.equal(agent.maxTotalSockets, Infinity)
      mark('maxFreeSockets', 'maxSockets', 'maxTotalSockets')
    } finally {
      agent.destroy()
    }
    const configured = new api.Agent({
      maxSockets: 0, maxFreeSockets: 0, maxTotalSockets: 1.5, keepAliveMsecs: 0, agentKeepAliveTimeoutBuffer: Infinity,
    })
    try {
      assert.equal(configured.maxSockets, http.Agent.defaultMaxSockets)
      assert.equal(configured.maxFreeSockets, 256)
      assert.equal(configured.maxTotalSockets, 1.5)
      assert.equal(configured.keepAliveMsecs, 1000)
      assert.equal(configured.agentKeepAliveTimeoutBuffer, 1000)
      assert.equal(configured.options.noDelay, true)
      assert.equal(configured.options.path, null)
      assert.equal(Object.getPrototypeOf(configured.options), null)
    } finally {
      configured.destroy()
    }
    for (const maxTotalSockets of [null, '2']) {
      assert.throws(() => new api.Agent({ maxTotalSockets }), { code: 'ERR_INVALID_ARG_TYPE' })
    }
    for (const maxTotalSockets of [NaN, 0, -1]) {
      assert.throws(() => new api.Agent({ maxTotalSockets }), { code: 'ERR_OUT_OF_RANGE' })
    }
    assert.throws(() => new api.Agent({ scheduling: 'invalid' }), { code: 'ERR_INVALID_ARG_VALUE' })
    const server = api.createServer()
    const mark = capture(name + 'Server', server)
    for (const [key, value] of Object.entries({
      headersTimeout: 60000, keepAliveTimeout: 5000, keepAliveTimeoutBuffer: 1000,
      maxHeadersCount: null, requestTimeout: 300000, timeout: 0,
    })) {
      assert.equal(server[key], value, name + key)
      mark(key)
    }
    if (api === http) {
      assert.equal(server.maxRequestsPerSocket, 0)
      mark('maxRequestsPerSocket')
    } else {
      assert.equal(Object.hasOwn(server, 'maxRequestsPerSocket'), false)
    }
    server.close()
  }

  // 只在未交付连接时观察报头。自定义连接器返回确定的失败，不进行解析或连接。
  for (const [options, host, header] of [
    [{ hostname: 'Mixed.Example', host: 'ignored.invalid', port: 8123 }, 'Mixed.Example', 'Mixed.Example:8123'],
    [{ host: '::1' }, '::1', '[::1]:80'],
    [{ host: 'local.test', setHost: false }, 'local.test', undefined],
    [{ host: 'local.test', headers: { Host: 'custom.test' } }, 'local.test', 'custom.test'],
  ]) {
    let complete
    const request = http.request({
      ...options, method: 'post', createConnection(settings, callback) {
        assert.equal(settings.host, host)
        complete = callback
      },
    })
    try {
      assert.equal(request.host, host)
      assert.equal(request.getHeader('host'), header)
      if (options.hostname) {
        const mark = capture('node:http.ClientRequest', request)
        assert.equal(request.method, 'POST')
        assert.equal(request.protocol, 'http:')
        assert.equal(request.maxHeadersCount, null)
        mark('host', 'method', 'protocol', 'maxHeadersCount')
        for (const key of ['aborted', 'destroyed', 'finished', 'reusedSocket', 'sendDate', 'strictContentLength']) {
          assert.equal(request[key], false, key)
          mark(key)
        }
      }
      const stopped = new Error('no transport')
      const failure = once(request, 'error')
      complete(stopped)
      assert.equal((await failure)[0], stopped)
    } finally {
      request.destroy()
      assert.equal(request.destroyed, true)
    }
  }
  const socket = new (require('node:net').Socket)()
  const incoming = new http.IncomingMessage(socket)
  const response = new http.ServerResponse(incoming)
  try {
    const input = capture('node:http.IncomingMessage', incoming)
    for (const [key, value] of Object.entries({
      aborted: false, complete: false, httpVersion: null, method: null, rawHeaders: [], rawTrailers: [],
      socket, statusCode: null, statusMessage: null, url: '',
    })) {
      if (Array.isArray(value)) assert.deepEqual(incoming[key], value)
      else assert.equal(incoming[key], value, key)
      input(key)
    }
    const output = capture('node:http.ServerResponse', response)
    assert.equal(response.req, incoming)
    assert.equal(response.sendDate, true)
    assert.equal(response.finished, false)
    assert.equal(response.strictContentLength, false)
    response.strictContentLength = true
    response.setHeader('Content-Length', 2)
    assert.throws(() => response.end('中'), { code: 'ERR_HTTP_CONTENT_LENGTH_MISMATCH' })
    assert.equal(response.finished, false)
    output('req', 'sendDate', 'finished', 'strictContentLength')
  } finally {
    response.destroy()
    incoming.destroy()
    socket.destroy()
  }
}

// 原生端路径位于本例的临时工作目录，系统引擎只使用当前内存卷的管道。
async function connectionLimit(require, capture) {
  const assert = require('node:assert/strict')
  const net = require('node:net')
  const { once } = require('node:events')
  const path = 'limit.sock'
  const server = net.createServer()
  assert.equal(Object.hasOwn(server, 'maxConnections'), false)
  server.maxConnections = 0
  server.listen(path)
  await once(server, 'listening')
  let first, second, peer
  try {
    const mark = capture('node:net.Server', server)
    assert.equal(server.maxConnections, 0)
    const dropped = once(server, 'drop')
    first = net.connect(path)
    const closed = once(first, 'close')
    first.resume()
    assert.deepEqual(await dropped, [])
    await closed
    assert.equal(await new Promise((resolve, reject) => {
      server.getConnections((error, count) => error ? reject(error) : resolve(count))
    }), 0)

    server.maxConnections = null
    const accepted = once(server, 'connection')
    second = net.connect(path)
    ;[peer] = await accepted
    assert.equal(peer.server, server)
    assert.equal(server.maxConnections, null)
    mark('maxConnections')
  } finally {
    first?.destroy()
    second?.destroy()
    peer?.destroy()
    await new Promise(resolve => server.close(resolve))
  }
}

async function connections(require, capture) {
  const assert = require('node:assert/strict')
  const tls = require('node:tls')
  const socket = new tls.TLSSocket()
  try {
    assert.equal(Object.hasOwn(socket, 'timeout'), false)
    socket.setTimeout(2000)
    const mark = capture('node:tls.TLSSocket', socket)
    assert.equal(socket.timeout, 2000)
    assert.equal(socket.connecting, true)
    assert.equal(socket.server, undefined)
    socket.setTimeout(0)
    assert.equal(socket.timeout, 0)
    mark('timeout', 'connecting', 'server')
    assert.equal(socket.alpnProtocol, null)
    assert.equal(socket.authorizationError, null)
    assert.equal(socket.authorized, false)
    assert.equal(socket.encrypted, true)
    assert.equal(socket.servername, null)
    mark('alpnProtocol', 'authorizationError', 'authorized', 'encrypted', 'servername')
  } finally {
    socket.destroy()
  }
}

// 两个地址的端口在整个请求期间均由当前夹具持有。只建立 TCP 连接，不发送应用数据。
async function tcpFamily(require, capture, endpoint) {
  const assert = require('node:assert/strict')
  const { Socket } = require('node:net')
  const errno = -require('node:os').constants.errno.ECONNREFUSED
  const candidates = [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }]
  async function probe(port, success) {
    const socket = new Socket()
    const trace = []
    const failures = []
    let aggregate
    const record = (event, ...fields) => {
      trace.push([event, socket.autoSelectFamilyAttemptedAddresses?.slice(), ...fields])
    }
    try {
      assert.equal(Object.hasOwn(socket, 'timeout'), false)
      socket.setTimeout(2000)
      assert.equal(socket.timeout, 2000)
      assert.equal(socket.connecting, false)
      assert.equal(socket.server, null)
      socket.setTimeout(0)
      assert.equal(socket.timeout, 0)
      assert.equal(Object.hasOwn(socket, 'autoSelectFamilyAttemptedAddresses'), false)
      socket.on('lookup', (...args) => record('lookup', ...args))
      socket.on('connectionAttempt', (...args) => record('attempt', ...args))
      socket.on('connectionAttemptTimeout', () => record('unexpected timeout'))
      socket.on('connectionAttemptFailed', (ip, number, family, error) => {
        record('failed', ip, number, family)
        failures.push(error)
      })
      socket.on('connect', () => {
        record('connect', socket.remoteAddress, socket.remotePort, socket.remoteFamily)
        if (!success || socket.remoteAddress !== '127.0.0.1') socket.destroy()
      })
      socket.on('ready', () => {
        record('ready')
        socket.destroy()
      })
      socket.on('error', error => {
        aggregate = error
        record('error')
      })
      const closed = new Promise(resolve => socket.once('close', hadError => {
        record('close', hadError)
        resolve()
      }))
      socket.connect({
        host: 'localhost', port, autoSelectFamily: true,
        lookup(host, options, callback) {
          record('resolver', host, options.all)
          process.nextTick(callback, null, candidates)
        },
      })
      await closed
      const first = ['::1:' + port]
      const both = [...first, '127.0.0.1:' + port]
      assert.deepEqual(trace, [
        ['resolver', undefined, 'localhost', true],
        ['lookup', undefined, null, '::1', 6, 'localhost'],
        ['lookup', undefined, null, '127.0.0.1', 4, 'localhost'],
        ['attempt', [], '::1', port, 6],
        ['failed', first, '::1', port, 6],
        ['attempt', first, '127.0.0.1', port, 4],
        ...(success ? [['connect', both, '127.0.0.1', port, 'IPv4'], ['ready', both]]
          : [['failed', both, '127.0.0.1', port, 4], ['error', both]]),
        ['close', both, !success],
      ])
      assert.equal(failures.length, success ? 1 : 2)
      for (const [index, error] of failures.entries()) {
        assert.ok(error instanceof Error)
        assert.equal(error.code, 'ECONNREFUSED')
        assert.equal(error.errno, errno)
        assert.equal(error.syscall, 'connect')
        assert.equal(error.address, candidates[index].address)
        assert.equal(error.port, port)
        assert.equal(error.message, 'connect ECONNREFUSED ' + both[index])
      }
      if (success) assert.equal(aggregate, undefined)
      else {
        assert.ok(aggregate instanceof AggregateError)
        assert.equal(aggregate.code, 'ECONNREFUSED')
        assert.equal(aggregate.errors.length, 2)
        failures.forEach((error, index) => assert.equal(aggregate.errors[index], error))
      }
      assert.deepEqual(socket.autoSelectFamilyAttemptedAddresses, both)
      if (success) {
        const mark = capture('node:net.Socket', socket)
        mark('timeout', 'connecting', 'server', 'autoSelectFamilyAttemptedAddresses')
      } else {
        // 错误声明的地址族在实际拨号前失败。同一个数字地址配合正确地址族时仍要尝试。
        const mixed = new Socket()
        const rejected = []
        mixed.on('connectionAttemptFailed', (ip, port, family, failure) => rejected.push([family, failure.code]))
        const failed = require('node:events').once(mixed, 'error')
        mixed.connect({
          host: 'localhost', port, autoSelectFamily: true,
          lookup(name, options, done) {
            const incorrect = { address: '127.0.0.1', family: 6 }
            process.nextTick(done, null, [incorrect, incorrect, candidates[1]])
          },
        })
        const [error] = await failed
        assert.ok(error instanceof AggregateError)
        assert.deepEqual(rejected, [[6, 'EINVAL'], [4, 'ECONNREFUSED']])
        assert.deepEqual(error.errors.map(item => item.code), ['EINVAL', 'ECONNREFUSED'])
        assert.deepEqual(mixed.autoSelectFamilyAttemptedAddresses, Array(2).fill('127.0.0.1:' + port))
      }
    } finally {
      socket.destroy()
    }
  }
  for (const success of [true, false]) {
    if (typeof familyFixturePorts !== 'undefined') {
      await probe(familyFixturePorts[success ? 0 : 1], success)
      continue
    }
    const first = await endpoint(require, 6)
    let second
    try {
      second = await endpoint(require, 4, first.port, success)
      await probe(first.port, success)
    } finally {
      await Promise.all([first.close(), second?.close()])
    }
  }
}

async function terminal(require, capture) {
  const assert = require('node:assert/strict')
  const tty = require('node:tty')
  const master = Number(process.env.TEST_PTY_MASTER ?? 65536)
  const slave = Number(process.env.TEST_PTY_SLAVE ?? 65537)
  assert.ok(tty.isatty(master) && tty.isatty(slave))
  const reader = new tty.ReadStream(slave)
  const writer = new tty.WriteStream(master)
  try {
    const read = capture('node:tty.ReadStream', reader)
    const write = capture('node:tty.WriteStream', writer)
    assert.equal(reader.isRaw, false)
    assert.equal(reader.isTTY, true)
    assert.equal(reader.rawMode, false)
    read('isRaw', 'isTTY', 'rawMode')
    assert.deepEqual([writer.columns, writer.rows], [80, 24])
    assert.deepEqual(writer.getWindowSize(), [writer.columns, writer.rows])
    write('columns', 'rows')
  } finally {
    reader.destroy()
    writer.destroy()
  }
}

export const networkCollectors = {
  'http-fields': httpFields, 'connection-limit': connectionLimit, connections, 'tcp-family': tcpFamily, terminal,
}
