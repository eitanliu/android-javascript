// 只读取真实实例上的字段。请求使用未交付的自定义连接器，写入只在本例中排队。
function outgoing(require, absent) {
  const assert = require('node:assert/strict')
  const http = require('node:http')
  function observe(message, chunked, keepAlive) {
    for (const [key, value] of Object.entries({
      chunkedEncoding: false, shouldKeepAlive: keepAlive, useChunkedEncodingByDefault: chunked, writable: true,
    })) {
      assert.equal(Object.hasOwn(message, key), true)
      assert.equal(message[key], value)
    }
  }
  const base = new http.OutgoingMessage()
  absent('http.OutgoingMessage', base)
  observe(base, true, true)
  assert.equal(base.finished, false)
  assert.equal(base.sendDate, false)
  assert.equal(base.destroyed, false)
  base.destroy()
  assert.equal(base.destroyed, true)
  for (const method of ['GET', 'POST']) {
    const request = http.request({ method, host: 'local.invalid', createConnection() {} })
    request.on('error', () => {})
    try {
      absent('http.ClientRequest', request)
      observe(request, method === 'POST', false)
      if (method === 'POST') request.write('a')
      request.end()
      assert.equal(request.chunkedEncoding, method === 'POST')
    } finally {
      request.destroy()
    }
  }
  for (const minor of [0, 1]) {
    const response = new http.ServerResponse({ method: 'GET', httpVersionMajor: 1, httpVersionMinor: minor, headers: {} })
    absent('http.ServerResponse', response)
    observe(response, minor === 1, minor === 1)
    assert.equal(response.destroyed, false)
    response.write('a')
    assert.equal(response.chunkedEncoding, minor === 1)
    response.end()
    response.destroy()
    assert.equal(response.destroyed, true)
  }
  return 'ok'
}

function agents(require) {
  const assert = require('node:assert/strict')
  for (const [name, protocol, port] of [['http', 'http:', 80], ['https', 'https:', 443]]) {
    const { Agent } = require('node:' + name)
    for (const [settings, expected] of [
      [{}, [protocol, port]], [{ protocol: null, defaultPort: null }, [protocol, port]],
      [{ protocol: '', defaultPort: 0 }, ['http:', 80]],
      [{ protocol: 'custom:', defaultPort: 4321 }, ['custom:', 4321]],
    ]) {
      const options = Object.freeze({ keepAlive: true, ...settings })
      const agent = new Agent(options)
      try {
        assert.notEqual(agent.options, options)
        assert.equal(Object.getPrototypeOf(agent.options), null)
        assert.deepEqual([agent.protocol, agent.defaultPort], expected)
        const values = { ...options }
        if (name === 'https') {
          values.protocol ??= 'https:'
          values.defaultPort ??= 443
        }
        assert.deepEqual({ ...agent.options }, { ...values, noDelay: true, path: null })
      } finally {
        agent.destroy()
      }
    }
  }
  return 'ok'
}

function sockets(require, absent) {
  const assert = require('node:assert/strict')
  const { Socket } = require('node:net')
  const { TLSSocket } = require('node:tls')
  const server = require('node:net').createServer()
  try {
    assert.equal(server.listening, false)
    absent('net.Server', server)
  } finally {
    server.close()
  }
  for (const allowHalfOpen of [true, false]) {
    for (const socket of [new Socket({ allowHalfOpen }), new TLSSocket(undefined, { allowHalfOpen })]) {
      try {
        absent(socket instanceof TLSSocket ? 'tls.TLSSocket' : 'net.Socket', socket)
        assert.equal(Object.hasOwn(socket, 'allowHalfOpen'), true)
        assert.equal(socket.allowHalfOpen, allowHalfOpen)
        socket.allowHalfOpen = !allowHalfOpen
        assert.equal(socket.allowHalfOpen, !allowHalfOpen)
      } finally {
        socket.destroy()
      }
    }
  }
  return 'ok'
}

// 原生端的管道位于本例临时工作目录，Android 只使用本会话内存卷。
async function localHttp(require, absent) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const net = require('node:net')
  const server = require('node:http').createServer()
  const path = 'receiver.sock'
  let refused, accepted
  try {
    assert.equal('maxConnections' in server, false)
    server.maxConnections = 0
    server.listen(path)
    await once(server, 'listening')
    const drop = once(server, 'drop')
    refused = net.connect(path)
    const closed = once(refused, 'close')
    refused.resume()
    assert.deepEqual(await drop, [])
    await closed
    server.maxConnections = 1
    const next = once(server, 'request')
    accepted = net.connect(path)
    const end = once(accepted, 'end')
    accepted.resume()
    accepted.write('GET /version HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
    const [request, response] = await next
    absent('http.Server', server)
    absent('http.IncomingMessage', request)
    assert.equal(server.maxConnections, 1)
    assert.equal(request.url, '/version')
    assert.equal(request.httpVersionMajor, 1)
    assert.equal(request.httpVersionMinor, 1)
    response.end('ok')
    await end
  } finally {
    refused?.destroy()
    accepted?.destroy()
    await new Promise(resolve => server.close(resolve))
  }
  return 'ok'
}

// 在内存双工连接上接收真实 HTTP/2 请求，验证兼容响应保存的请求身份及正文。
async function responseRequest(require, absent) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const h2 = require('node:http2')
  const [left, right] = require('node:stream').duplexPair()
  const server = h2.performServerHandshake(right)
  const client = h2.connect('http://local.invalid', { createConnection: () => left })
  try {
    const next = once(server, 'stream')
    const request = client.request({ ':path': '/instance' })
    const body = []
    const end = once(request, 'end')
    request.on('data', data => body.push(data))
    const [stream, headers, , raw] = await next
    const incoming = new h2.Http2ServerRequest(stream, headers, {}, raw)
    const response = new h2.Http2ServerResponse(stream)
    absent('http2.Http2ServerRequest', incoming)
    absent('http2.Http2ServerResponse', response)
    assert.equal(response.req, incoming)
    assert.equal(response.req.stream, stream)
    assert.equal(response.req.url, '/instance')
    assert.equal(response.writable, true)
    incoming.resume()
    response.end(response.req.url)
    await end
    assert.equal(Buffer.concat(body).toString(), '/instance')
  } finally {
    client.destroy()
    server.destroy()
  }
  return 'ok'
}

// 身份只在原生用例进程生成，设备单独使用本次的系统证书和固定回环端口。
async function credentials(require) {
  const { default: fixture } = await import('../test/audit/rsa-fixture.cjs')
  const pfx = Buffer.from(fixture.bundle().input.bundle, 'base64')
  const passphrase = 'fixture'
  const ca = require('node:crypto').parsePKCS12(pfx, { passphrase }).certificate.toString()
  return { server: { pfx, passphrase }, client: { ca, servername: 'fixture.test' } }
}

async function secureLimit(require, absent, identity, type) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const host = '127.0.0.1'
  const https = require('node:https')
  const android = globalThis.secureLimitServer !== undefined
  const keys = android ? null : await identity(require)
  const server = android ? globalThis.secureLimitServer : require('node:' + type).createServer(keys.server)
  const requests = []
  let accepted = 0
  let peer, refused, request
  const failures = []
  server.on('tlsClientError', error => failures.push(error.code))
  server.on('secureConnection', socket => {
    accepted++
    peer = socket
    if (type === 'tls') {
      let headers = ''
      socket.on('data', data => {
        headers += data.toString('ascii')
        if (!headers.includes('\r\n\r\n')) return
        requests.push(headers.split('\r\n')[0])
        socket.end('HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n')
      })
    }
  })
  if (type === 'https') {
    assert.equal('maxRequestsPerSocket' in server, false)
    server.maxRequestsPerSocket = 1
    server.on('request', (req, res) => {
      requests.push([req.method, req.url, res.maxRequestsOnConnectionReached])
      res.writeHead(204)
      res.end()
    })
  }
  try {
    assert.equal('maxConnections' in server, false)
    server.maxConnections = 0
    if (!android) {
      server.listen(0, host)
      await once(server, 'listening')
    }
    const { port } = server.address()
    const dropped = once(server, 'drop')
    let from
    if (android) from = await globalThis.host.http2Drop()
    else {
      refused = require('node:net').connect(port, host)
      const end = once(refused, 'end')
      await once(refused, 'connect')
      from = refused.localPort
      refused.resume()
      await end
    }
    const [info] = await dropped
    assert.deepEqual([info.localAddress, info.localPort, info.remoteAddress, info.remotePort], [host, port, host, from])
    assert.equal(accepted, 0)
    assert.equal(server.maxConnections, 0)
    server.maxConnections = 1
    if (android) assert.equal(await globalThis.host.http2Get(), 204)
    else {
      request = https.get({ host, port, path: '/limit', ...keys.client, headers: { connection: 'keep-alive' } })
      const [response] = await once(request, 'response')
      assert.equal(response.socket.authorized, true)
      assert.equal(response.statusCode, 204)
      assert.equal(response.headers.connection, 'close')
      response.resume()
      await once(response, 'end')
    }
    assert.equal(server.maxConnections, 1)
    assert.equal(accepted, 1)
    absent(type + '.Server', server)
    assert.deepEqual(failures, [])
    if (type === 'https') {
      assert.equal(server.maxRequestsPerSocket, 1)
      assert.deepEqual(requests, [['GET', '/limit', true]])
    } else assert.deepEqual(requests, ['GET /limit HTTP/1.1'])
    return 'ok'
  } finally {
    refused?.destroy()
    request?.destroy()
    peer?.destroy()
    await new Promise(resolve => server.close(resolve))
  }
}

async function tlsAttempts(require, absent, identity) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const tls = require('node:tls')
  let server, rejected, socket, peer
  let port, options
  try {
    if (typeof tlsFamilyPort === 'number') {
      port = tlsFamilyPort
      options = { servername: 'localhost' }
    } else {
      const { connectionEndpoint } = await import('./connection-endpoint.mjs')
      const keys = await identity(require)
      options = keys.client
      rejected = await connectionEndpoint(require, 6)
      port = rejected.port
      server = tls.createServer(keys.server, client => {
        peer = client
        client.end('ok')
      })
      server.listen(port, '127.0.0.1')
      await once(server, 'listening')
    }
    socket = tls.connect({
      ...options, host: 'localhost', port, autoSelectFamily: true,
      lookup(name, settings, callback) {
        assert.equal(name, 'localhost')
        assert.equal(settings.all, true)
        process.nextTick(callback, null, [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }])
      },
    })
    const order = []
    socket.on('connectionAttempt', address => order.push(address))
    const chunks = []
    const end = once(socket, 'end')
    socket.on('data', chunk => chunks.push(chunk))
    await once(socket, 'secureConnect')
    assert.equal(socket.authorized, true)
    assert.deepEqual(order, ['::1', '127.0.0.1'])
    assert.deepEqual(socket.autoSelectFamilyAttemptedAddresses, ['::1:' + port, '127.0.0.1:' + port])
    await end
    assert.equal(Buffer.concat(chunks).toString(), 'ok')
    return 'ok'
  } finally {
    socket?.destroy()
    peer?.destroy()
    server?.close()
    await rejected?.close()
  }
}

// 从当前实例和真实导出构造器检查完整属性链。漏跑接收者时整个样本必须失败。
async function verifyReceivers(require, run, paths, ...args) {
  const assert = require('node:assert/strict')
  const pending = new Set(paths)
  function absent(owner, receiver) {
    const [module, name] = owner.split('.')
    const Type = require('node:' + module)[name]
    assert.ok(receiver instanceof Type, owner)
    const prefix = 'node:' + owner + '.'
    for (const path of paths) {
      if (!path.startsWith(prefix)) continue
      const field = path.slice(prefix.length)
      const target = field.startsWith('prototype') ? receiver : Type
      const key = field === 'prototype[Symbol.asyncDispose]' ? Symbol.asyncDispose : field.replace(/^prototype\./, '')
      if (field === 'prototype[Symbol.asyncDispose]') assert.equal(typeof key, 'symbol')
      assert.equal(Reflect.has(target, key), false, path)
      pending.delete(path)
    }
  }
  const result = await run(require, absent, ...args)
  assert.deepEqual([...pending], [])
  return result
}

export function httpReceiverCases() {
  const stream = ['fromWeb', 'toWeb', 'prototype.compose', 'prototype.setDefaultEncoding',
    'prototype.writableAborted', 'prototype[Symbol.asyncDispose]']
  const readable = ['prototype.asIndexedPairs']
  const duplex = [...readable, 'prototype.writableAborted']
  const server = ['prototype.connections']
  function sample(name, check, paths, mode = 'default', input) {
    const id = 'behavior/http-receivers-' + name
    const types = {}
    const absent = []
    for (const [owner, [members, missing = []]] of Object.entries(paths)) {
      const prefix = 'node:' + owner + '.'
      for (const member of members.split(' ').filter(Boolean)) types[prefix + 'prototype.' + member] = 'value'
      for (const key of missing) {
        types[prefix + key] = 'absent'
        absent.push(prefix + key)
      }
    }
    const apis = Object.keys(types)
    return {
      id, filename: id + '.cjs', category: 'behavior', mode, apis,
      modules: [...new Set(apis.map(path => path.split('.')[0]))],
      sourceVerificationTypes: types,
      source: 'return await (' + verifyReceivers + ')(require, ' + check + ', ' + JSON.stringify(absent) +
        (input ? ', ' + credentials + ', ' + JSON.stringify(input) : '') + ')',
    }
  }
  const flags = 'chunkedEncoding shouldKeepAlive useChunkedEncodingByDefault writable'
  return [
    sample('outgoing', outgoing, {
      'http.ClientRequest': [flags, [...stream, 'prototype.req']],
      'http.OutgoingMessage': [flags + ' destroyed finished sendDate', [...stream, 'prototype.req']],
      'http.ServerResponse': [flags + ' destroyed', stream],
    }),
    sample('agents', agents, { 'https.Agent': ['options'] }),
    sample('sockets', sockets, {
      'net.Socket': ['allowHalfOpen', duplex],
      'tls.TLSSocket': ['allowHalfOpen', duplex],
      'net.Server': ['', server],
    }),
    sample('limit', localHttp, {
      'http.Server': ['maxConnections', server],
      'http.IncomingMessage': ['httpVersionMajor httpVersionMinor', readable],
    }, 'memory'),
    sample('h2', responseRequest, {
      'http2.Http2ServerResponse': ['req writable', [...stream, 'prototype.closed', 'prototype.destroyed', 'prototype.errored']],
      'http2.Http2ServerRequest': ['', readable],
    }),
    sample('https', secureLimit, {
      'https.Server': ['maxConnections maxRequestsPerSocket', server],
    }, 'secure-limit-loopback', 'https'),
    sample('tls', secureLimit, { 'tls.Server': ['maxConnections', server] }, 'secure-limit-loopback', 'tls'),
    sample('tls-attempts', tlsAttempts, {
      'tls.TLSSocket': ['autoSelectFamilyAttemptedAddresses'],
    }, 'tls-family-loopback', 'tls'),
  ]
}
