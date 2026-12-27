const assert = require('node:assert/strict')
const { once } = require('node:events')
const { duplexPair } = require('node:stream')
const http = require('node:http')
const tick = () => new Promise(resolve => setImmediate(resolve))
const request = (url, tail = '') => 'GET /' + url + ' HTTP/1.1\r\nHost: local.test\r\n' + tail + '\r\n'
assert.throws(() => http.createServer({ keepAliveTimeoutBuffer: -1 }), { code: 'ERR_OUT_OF_RANGE' })
assert.throws(() => http.createServer({ keepAliveTimeoutBuffer: '1' }), { code: 'ERR_INVALID_ARG_TYPE' })

// 同一连接顺序交付，达到上限后告知对端关闭；仍收到的额外请求进入 dropRequest。
{
  const server = http.createServer({ keepAliveTimeout: 2200, keepAliveTimeoutBuffer: 111 })
  assert.equal(server.maxRequestsPerSocket, 0)
  assert.equal(server.keepAliveTimeoutBuffer, 111)
  server.maxRequestsPerSocket = 2
  const [peer, socket] = duplexPair()
  const times = []
  socket.setTimeout = delay => { times.push(delay); return socket }
  let wire = ''
  peer.on('data', data => { wire += data })
  try {
    server.emit('connection', socket)
    for (const part of ['first', 'second']) {
      const next = once(server, 'request')
      peer.write(request(part))
      const [incoming, response] = await next
      assert.equal(incoming.socket, socket)
      assert.equal(incoming.url, '/' + part)
      assert.equal(response.shouldKeepAlive, true)
      assert.equal(response.maxRequestsOnConnectionReached, part === 'second')
      const done = once(response, 'finish')
      response.end(part)
      await done
      await tick()
      assert.equal(times.at(-1), 2311)
    }
    assert.match(wire, /connection: keep-alive\r\n/i)
    assert.match(wire, /keep-alive: timeout=2, max=2\r\n/i)
    assert.match(wire, /firstHTTP\/1.1 200 OK/)
    assert.match(wire, /connection: close\r\n/i)
    assert.ok(wire.endsWith('second'))
    const dropped = once(server, 'dropRequest')
    peer.write(request('third'))
    const [denied, transport] = await dropped
    assert.equal(denied.url, '/third')
    assert.equal(transport, socket)
    await tick()
    assert.match(wire, /secondHTTP\/1.1 503 Service Unavailable/)
  } finally {
    socket.destroy()
    peer.destroy()
    server.close()
  }
}

// 两条流水线请求共用输入块，第二个处理器先结束仍须按请求顺序输出。
{
  const [peer, socket] = duplexPair()
  const server = http.createServer()
  assert.equal(server.keepAliveTimeoutBuffer, 1000)
  let first
  let wire = ''
  const calls = []
  server.on('request', (incoming, response) => {
    calls.push(incoming.url)
    if (incoming.url === '/a') first = response
    else {
      response.end('two')
      first.end('one')
    }
  })
  try {
    peer.on('data', chunk => { wire += chunk })
    const end = once(peer, 'end')
    server.emit('connection', socket)
    peer.write(request('a') + request('b', 'Connection: close\r\n'))
    await end
    assert.deepEqual(calls, ['/a', '/b'])
    assert.match(wire, /oneHTTP\/1.1 200 OK/)
    assert.ok(wire.endsWith('two'))
  } finally {
    peer.destroy()
    socket.destroy()
    server.close()
  }
}
// 同一块同时包含大正文和下一条报头时，正文不能累计到下一条报头的字节数。
{
  const [peer, socket] = duplexPair()
  const received = []
  const server = http.createServer({ maxHeaderSize: 1024 }, (req, res) => {
    const row = [req.url, 0]
    received.push(row)
    req.on('data', data => { row[1] += data.length })
    req.on('end', () => res.end('ok'))
  })
  const failure = once(server, 'clientError').then(([error]) => { throw error })
  try {
    peer.resume()
    const end = once(peer, 'end')
    server.emit('connection', socket)
    const body = 'x'.repeat(100000)
    peer.write('POST /body HTTP/1.1\r\nHost: local.test\r\nContent-Length: ' + body.length + '\r\n\r\n' +
      body + request('next', 'Connection: close\r\n'))
    await Promise.race([end, failure])
    assert.deepEqual(received, [['/body', body.length], ['/next', 0]])
  } finally {
    socket.destroy()
    peer.destroy()
    server.close()
  }
}

// 无正文响应的长度只来自显式报头。后续请求仍应紧接报头末尾，不能携带被省略的正文。
{
  const [peer, socket] = duplexPair()
  const server = http.createServer((req, res) => {
    res.sendDate = false
    if (req.url === '/cached') {
      res.statusCode = 304
      res.setHeader('Content-Length', 8)
    }
    res.end(req.url === '/last' ? 'tail' : 'skip')
  })
  try {
    const chunks = []
    peer.on('data', chunk => chunks.push(chunk))
    const end = once(peer, 'end')
    server.emit('connection', socket)
    peer.write('HEAD /meta HTTP/1.1\r\nHost: local.test\r\n\r\n' +
      request('cached') + request('last', 'Connection: close\r\n'))
    await end
    const [head, cached, last, tail] = Buffer.concat(chunks).toString().split('\r\n\r\n')
    assert.doesNotMatch(head, /content-length/i)
    assert.match(cached, /^HTTP\/1\.1 304 /)
    assert.match(cached, /content-length: 8/i)
    assert.match(last, /^HTTP\/1\.1 200 /)
    assert.equal(tail, 'tail')
  } finally {
    peer.destroy()
    socket.destroy()
    server.close()
  }
}

// 流水线的首个请求尚未消费，第二个请求正文中途结束。两者都应收到中断通知并释放。
{
  const [peer, socket] = duplexPair()
  const requests = []
  const server = http.createServer((req, res) => {
    requests.push({ req, error: once(req, 'error'), closed: new Promise(resolve => req.once('close', resolve)) })
    if (req.url === '/first') res.write('waiting')
    else res.end('queued')
  })
  try {
    peer.resume()
    server.emit('connection', socket)
    const failed = once(server, 'clientError')
    peer.end(request('first') + 'POST /second HTTP/1.1\r\nHost: local.test\r\nContent-Length: 4\r\n\r\nx')
    const [error, transport] = await failed
    assert.equal(transport, socket)
    assert.equal(error.code, 'HPE_INVALID_EOF_STATE')
    assert.equal(error.reason, 'Invalid EOF state')
    socket.destroy()
    assert.equal(requests.length, 2)
    for (const entry of requests) {
      const [failure] = await entry.error
      await entry.closed
      assert.equal(failure.code, 'ECONNRESET')
      assert.equal(failure.message, 'aborted')
      assert.equal(entry.req.aborted, true)
      assert.equal(entry.req.signal.aborted, true)
      assert.equal(entry.req.destroyed, true)
    }
  } finally {
    peer.destroy()
    socket.destroy()
    server.close()
  }
}

// 请求明确关闭连接后，即使响应还没有生成，也不能再交付一个后续请求。
for (const scenario of ['combined', 'split', 'finished']) {
  const [peer, socket] = duplexPair()
  const seen = []
  const server = http.createServer((req, res) => {
    seen.push(req.url)
    if (scenario === 'finished') res.end('ok')
  })
  try {
    const data = []
    peer.on('data', chunk => data.push(chunk))
    server.emit('connection', socket)
    const failed = once(server, 'clientError')
    const first = request('only', 'Connection: close\r\n')
    const later = '\r\n' + request('later')
    if (scenario === 'split') {
      peer.write(first)
      await tick()
      peer.write(later)
    } else peer.write(first + later)
    const [error, owner] = await failed
    assert.equal(owner, socket)
    assert.equal(error.code, 'HPE_CLOSED_CONNECTION')
    assert.equal(error.bytesParsed, (scenario === 'split' ? 0 : first.length) + 3)
    socket.destroy()
    if (scenario === 'finished') {
      await tick()
      assert.ok(Buffer.concat(data).toString().endsWith('\r\n\r\nok'))
    }
    assert.deepEqual(seen, ['/only'])
  } finally {
    socket.destroy()
    peer.destroy()
    server.close()
  }
}
'ok'
