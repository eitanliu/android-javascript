const assert = require('node:assert/strict')
const http = require('node:http')
const { once } = require('node:events')
const { duplexPair, PassThrough } = require('node:stream')

// 只使用内存双工流，不监听端口。长度按编码后的字节计算，失败分块不影响补写。
function response(method = 'GET', minor = 1) {
  return new http.ServerResponse({ method, httpVersionMajor: 1, httpVersionMinor: minor })
}
function mismatch(actual, expected) {
  return {
    name: 'Error',
    code: 'ERR_HTTP_CONTENT_LENGTH_MISMATCH',
    message: "Response body's content-length of " + actual +
      ' byte(s) does not match the content-length of ' + expected + ' byte(s) set in header',
  }
}
const base = new http.OutgoingMessage()
assert.equal(base.strictContentLength, false)
assert.equal(base.chunkedEncoding, false)
assert.equal(base.sendDate, false)
assert.equal(base.shouldKeepAlive, true)
assert.equal(base.useChunkedEncodingByDefault, true)
base.destroy()
for (const minor of [0, 1]) {
  const res = response('GET', minor)
  assert.equal(res.shouldKeepAlive, minor === 1)
  assert.equal(res.useChunkedEncodingByDefault, minor === 1)
  assert.equal(res.sendDate, true)
  assert.equal(res.chunkedEncoding, false)
  res.write('data')
  assert.equal(res.chunkedEncoding, minor === 1)
  res.destroy()
}
for (const direct of [false, true]) {
  const res = response()
  const socket = new PassThrough()
  const output = []
  socket.on('data', chunk => output.push(chunk))
  res.assignSocket(socket)
  res.strictContentLength = true
  if (direct) res.writeHead(200, ['Content-Length', '5'])
  else res.setHeader('Content-Length', 5)
  res.write('中')
  assert.throws(() => res.end('x'), mismatch(4, 5))
  assert.throws(() => res.write('大'), mismatch(6, 5))
  assert.equal(res.writableEnded, false)
  const done = once(res, 'finish')
  res.end('ff00', 'hex')
  await done
  assert.equal(res.chunkedEncoding, false)
  assert.deepEqual(Buffer.concat(output).subarray(-5), Buffer.concat([Buffer.from('中'), Buffer.of(255, 0)]))
  socket.destroy()
}
for (const [method, status] of [['HEAD', 200], ['GET', 204], ['GET', 304]]) {
  const res = response(method)
  res.strictContentLength = true
  res.writeHead(status, { 'Content-Length': 5 })
  res.end()
  assert.equal(res.writableEnded, true)
  res.destroy()
}
const short = response()
short.strictContentLength = true
short.setHeader('Content-Length', '3')
assert.throws(() => short.end(), mismatch(0, 3))
assert.equal(short.writableEnded, false)
short.destroy()
for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH', 'TRACE', 'CONNECT']) {
  let connect
  const req = http.request({ method, createConnection(options, next) { connect = next } })
  assert.equal(req.maxHeadersCount, null)
  assert.equal(req.strictContentLength, false)
  assert.equal(req.sendDate, false)
  assert.equal(req.chunkedEncoding, false)
  assert.equal(req.useChunkedEncodingByDefault, ['POST', 'PUT', 'PATCH'].includes(method))
  if (method === 'POST') {
    req.strictContentLength = true
    req.setHeader('Content-Length', '3')
    assert.throws(() => req.end('abcd'), mismatch(4, 3))
    assert.equal(req.writableEnded, false)
  }
  const stopped = new Error('no transport')
  const failure = once(req, 'error')
  connect(stopped)
  assert.equal((await failure)[0], stopped)
  req.destroy()
}

// 重名字段分别计数。超过上限应在分发请求前报告报头溢出，0 允许全部字段。
for (const maximum of [2, 4, 0]) {
  const server = http.createServer()
  const [peer, socket] = duplexPair()
  try {
    assert.equal(server.maxHeadersCount, null)
    server.maxHeadersCount = maximum
    const result = Promise.race([once(server, 'clientError'), once(server, 'request')])
    server.emit('connection', socket)
    peer.write('GET / HTTP/1.1\r\nHost: unit.test\r\nX-T: a\r\nX-T: b\r\nConnection: close\r\n\r\n')
    const [message, response] = await result
    if (maximum === 2) {
      assert.equal(message.code, 'HPE_HEADER_OVERFLOW')
      assert.equal(message.reason, 'Header overflow')
      assert.equal(response, socket)
    } else {
      assert.equal(message.rawHeaders.length, 8)
      assert.equal(message.headers['x-t'], 'a, b')
      response.end()
    }
  } finally {
    peer.destroy()
    socket.destroy()
    server.close()
  }
}
'ok'
