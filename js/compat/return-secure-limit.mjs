// 服务端只在本机监听。原生端的临时证书不离开用例进程，设备端由宿主持有身份及固定端口的客户端。
export async function secureLimit(require, capture) {
  const assert = require('node:assert/strict')
  const http2 = require('node:http2')
  const { once } = require('node:events')
  const host = '127.0.0.1'
  const android = globalThis.secureLimitServer !== undefined
  let server = globalThis.secureLimitServer
  let options
  if (!android) {
    const { default: fixture } = await import('../test/audit/rsa-fixture.cjs')
    const pfx = Buffer.from(fixture.bundle().input.bundle, 'base64')
    const passphrase = 'fixture'
    const ca = require('node:crypto').parsePKCS12(pfx, { passphrase }).certificate.toString()
    options = { ca, servername: 'fixture.test' }
    server = http2.createSecureServer({ pfx, passphrase })
  }
  const count = () => new Promise((resolve, reject) => {
    server.getConnections((error, value) => error ? reject(error) : resolve(value))
  })
  let dropped, client
  const sessions = []
  const requests = []
  const failures = []
  const protocols = []
  let mark
  let closes = 0
  server.on('close', () => { closes++ })
  server.on('session', session => sessions.push(session))
  server.on('secureConnection', socket => protocols.push(socket.alpnProtocol))
  server.on('tlsClientError', error => failures.push(error.code))
  server.on('stream', (stream, headers) => {
    requests.push([headers[':method'], headers[':path'], stream.session.alpnProtocol])
    stream.respond({ ':status': 204 })
    stream.end()
  })
  try {
    assert.equal('maxConnections' in server, false)
    server.maxConnections = 0
    if (!android) {
      server.listen(0, host)
      await once(server, 'listening')
    }
    const { port } = server.address()
    mark = capture('node:http2.Http2SecureServer', server)
    assert.equal(server.listening, true)
    assert.equal(server.unref(), server)
    assert.equal(server.ref(), server)
    assert.equal(server.maxConnections, 0)
    const drop = once(server, 'drop')
    let remotePort
    if (android) {
      remotePort = await globalThis.host.http2Drop()
    } else {
      dropped = require('node:net').connect(port, host)
      const end = once(dropped, 'end')
      await once(dropped, 'connect')
      remotePort = dropped.localPort
      dropped.resume()
      await end
    }
    const [info] = await drop
    assert.deepEqual({ ...info }, {
      localAddress: host, localPort: port, localFamily: 'IPv4',
      remoteAddress: host, remotePort, remoteFamily: 'IPv4',
    })
    assert.equal(await count(), 0)
    assert.deepEqual([protocols, failures, sessions], [[], [], []])
    server.maxConnections = 1
    if (android) {
      assert.equal(await globalThis.host.http2Get(), 204)
    } else {
      client = http2.connect('https://' + host + ':' + port, options)
      await once(client, 'connect')
      assert.equal(client.socket.authorized, true)
      assert.equal(client.alpnProtocol, 'h2')
      const request = client.request({ ':path': '/limit' })
      const response = once(request, 'response')
      const end = once(request, 'end')
      request.end()
      request.resume()
      assert.equal((await response)[0][':status'], 204)
      await end
    }
    assert.equal(await count(), 1)
    assert.equal(server.maxConnections, 1)
    assert.equal(sessions.length, 1)
    assert.deepEqual(protocols, ['h2'])
    assert.deepEqual(failures, [])
    assert.deepEqual(requests, [['GET', '/limit', 'h2']])
    mark('maxConnections', 'listen', 'ref', 'unref', 'getConnections')
  } finally {
    dropped?.destroy()
    client?.destroy()
    for (const session of sessions) session.destroy()
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
  assert.equal(server.listening, false)
  assert.equal(server.address(), null)
  // 已关闭的 TLS 服务器允许重复异步释放，不得再次交付 close 事件。
  assert.equal(await server[Symbol.asyncDispose](), undefined)
  assert.equal(closes, 1)
  mark('close', '[Symbol.asyncDispose]')
}
