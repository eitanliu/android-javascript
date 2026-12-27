const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createServer } = require('node:http')
const { connect } = require('node:net')
const { once } = require('node:events')

// 请求已读完、响应仍在生成时，客户端的 EOF 默认关闭写端。明确开启半关闭后才可继续写。
const folder = fs.mkdtempSync('http-eof-')
try {
  for (const half of [false, true]) {
    const file = folder + '/' + Number(half) + '.sock'
    const observed = Promise.withResolvers()
    const server = createServer((request, response) => {
      request.resume()
      const socket = request.socket
      socket.once('end', () => {
        observed.resolve([socket.writableEnded, request.complete, request.aborted])
        if (half) response.end('last')
      })
      response.write('first')
    })
    assert.equal(server.httpAllowHalfOpen, false)
    if (half) server.httpAllowHalfOpen = true
    server.listen(file)
    await once(server, 'listening')
    try {
      const client = connect(file)
      const closed = once(client, 'close')
      let received = ''
      client.on('data', chunk => {
        received += chunk
        if (received.includes('first') && !client.writableEnded) client.end()
      })
      client.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n')
      assert.deepEqual(await observed.promise, [!half, true, false])
      await closed
      assert.equal(received.includes('last'), half)
    } finally {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  }
} finally {
  fs.rmSync(folder, { recursive: true, force: true })
}
'ok'
