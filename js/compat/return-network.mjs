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
    ['node:net.Socket', 'new net.Socket()，未连接，已设置超时', connection + ' autoSelectFamilyAttemptedAddresses'],
    ['node:tls.TLSSocket', 'new tls.TLSSocket()，握手前，已设置超时', connection + ' alpnProtocol authorizationError authorized encrypted servername'],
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
  const net = require('node:net')
  const tls = require('node:tls')
  for (const secure of [false, true]) {
    const socket = secure ? new tls.TLSSocket() : new net.Socket()
    try {
      assert.equal(Object.hasOwn(socket, 'timeout'), false)
      socket.setTimeout(2000)
      const mark = capture(secure ? 'node:tls.TLSSocket' : 'node:net.Socket', socket)
      assert.equal(socket.timeout, 2000)
      assert.equal(socket.connecting, secure)
      assert.equal(socket.server, secure ? undefined : null)
      socket.setTimeout(0)
      assert.equal(socket.timeout, 0)
      mark('timeout', 'connecting', 'server')
      if (secure) {
        assert.equal(socket.alpnProtocol, null)
        assert.equal(socket.authorizationError, null)
        assert.equal(socket.authorized, false)
        assert.equal(socket.encrypted, true)
        assert.equal(socket.servername, null)
        mark('alpnProtocol', 'authorizationError', 'authorized', 'encrypted', 'servername')
      }
    } finally {
      socket.destroy()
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

export const networkCollectors = { 'http-fields': httpFields, 'connection-limit': connectionLimit, connections, terminal }
