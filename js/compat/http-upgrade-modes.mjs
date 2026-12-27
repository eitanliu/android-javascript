import { readFileSync } from 'node:fs'

// 只回应当前连接上的请求。同一端点的 CONNECT 用于检查客户端事件，不连接或转发到其他地址。
async function reference(require, mode, exchange) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const server = require('node:http').createServer()
  const connect = mode.startsWith('connect')
  const ignored = mode.endsWith('ignored')
  const peer = Promise.withResolvers()
  let accepted
  server.on(connect ? 'connect' : 'upgrade', (request, socket, head) => {
    if (accepted) return socket.destroy()
    accepted = socket
    socket.on('error', peer.reject)
    socket.once('close', () => peer.reject(Error('Incomplete HTTP exchange')))
    try {
      const authority = '127.0.0.1:' + server.address().port
      assert.equal(request.method, connect ? 'CONNECT' : 'GET')
      assert.equal(request.url, connect ? authority : '/switch')
      assert.equal(request.headers.host, authority)
      if (!connect) assert.equal(request.headers.upgrade, 'example')
      assert.equal(head.length, 0)
      const response = mode === 'connect-refused' ? '403 Forbidden\r\nContent-Length: 4'
        : connect ? '200 OK\r\nX-Local: same'
          : '101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: example'
      const greeting = ignored || mode === 'agent' ? Buffer.alloc(0) : Buffer.of(0, 255, 42, 10)
      socket.write(Buffer.concat([Buffer.from('HTTP/1.1 ' + response + '\r\n\r\n'), greeting]))
      let received = ''
      socket.on('data', buffer => {
        received += buffer.toString('latin1')
        if (ignored || !'ping\n'.startsWith(received)) peer.reject(Error('Unexpected payload'))
        else if (received === 'ping\n') socket.end('pong', peer.resolve)
      })
      socket.once('end', () => {
        if (ignored) peer.resolve()
        else if (received !== 'ping\n') peer.reject(Error('Missing client payload'))
      })
    } catch (error) {
      peer.reject(error)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const [result] = await Promise.all([exchange(require, server.address().port, mode), peer.promise])
    return result
  } finally {
    accepted?.destroy()
    await new Promise(resolve => server.close(resolve))
  }
}

export function httpUpgradeCases() {
  const client = readFileSync(new URL('../../runtime/src/androidTest/assets/system-only/http-upgrade.js', import.meta.url), 'utf8')
  // 用相同的回环地址与响应验证不同的连接入口，按实际使用的方法登记证据。
  const modes = [
    ['direct', 'net.connect'], ['agent', 'http.Agent.prototype.createConnection'], ['ignored', 'net.connect'],
    ['connect', 'net.createConnection'], ['connect-refused', 'net.Socket.prototype.connect'],
    ['connect-ignored', 'net.Stream.prototype.connect'],
  ]
  return modes.map(([mode, entry]) => {
    const id = 'integration/http-switch-' + mode
    const apis = [
      'node:http.request', 'node:' + entry,
      'node:http.ClientRequest.prototype.setNoDelay', 'node:http.ClientRequest.prototype.setSocketKeepAlive',
    ]
    return {
      id, filename: id + '.cjs', category: 'integration', mode: 'http-upgrade-loopback',
      modules: ['node:http', 'node:net'], apis, verifiedApis: apis,
      verificationTypes: Object.fromEntries(apis.map(name => [name, 'call'])),
      source: client + '\nconst mode = ' + JSON.stringify(mode) + '\n' +
        'const exchange = (...args) => exchangeHttpUpgrade(...args, ' + JSON.stringify(entry) + ')\n' +
        'if (typeof httpUpgradePort === "number") return await exchange(require, httpUpgradePort, mode)\n' +
        'return await (' + reference.toString() + ')(require, mode, exchange)',
    }
  })
}
