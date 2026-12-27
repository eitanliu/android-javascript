const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const net = require('node:net')
const { once } = require('node:events')
const dir = fs.mkdtempSync('persistent-')
let next = 0
async function run(server, observe) {
  const path = dir + '/socket-' + ++next
  server.listen(path)
  await once(server, 'listening')
  const client = net.connect(path)
  try {
    await once(client, 'connect')
    await observe(client)
  } finally {
    client.destroy()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}
const get = name => 'GET /' + name + ' HTTP/1.1\r\nHost: sample.test\r\n\r\n'
try {
  // 尚未收到首条请求时先关闭监听器。已接收的连接仍应完成第一条请求并交付正文。
  const starting = http.createServer((req, res) => res.end('first'))
  const connected = once(starting, 'connection')
  await run(starting, async client => {
    const [peer] = await connected
    const ended = once(client, 'end')
    const chunks = []
    client.on('data', chunk => chunks.push(chunk))
    starting.closeIdleConnections()
    assert.equal(peer.destroyed, false)
    const closed = once(starting, 'close')
    starting.close()
    assert.equal(peer.destroyed, false)
    client.write('GET /first HTTP/1.1\r\nHost: sample.test\r\nConnection: close\r\n\r\n')
    await ended
    await closed
    assert.ok(Buffer.concat(chunks).toString().endsWith('\r\n\r\nfirst'))
  })

  // 响应完整且没有新请求时由实际空闲计时器收回连接。
  const finished = Promise.withResolvers()
  const server = http.createServer({ keepAliveTimeout: 65, keepAliveTimeoutBuffer: 30 }, (req, res) => {
    res.once('finish', finished.resolve)
    res.end('ready')
  })
  let socket
  server.on('connection', peer => { socket = peer })
  await run(server, async client => {
    const first = once(client, 'data')
    const eof = once(client, 'end')
    client.write(get('idle'))
    const [head] = await first
    assert.match(head.toString(), /connection: keep-alive\r\n/i)
    await finished.promise
    assert.equal(socket.timeout, 95)
    await eof
  })

  // 两个完整请求和一个分段请求共享连接，正文边界由 Content-Length 确定。
  const seen = []
  const responses = http.createServer(async (req, res) => {
    const entry = [req.url]
    seen.push(entry)
    entry.push(await require('node:stream/consumers').text(req))
    if (req.url === '/end') res.shouldKeepAlive = false
    res.end(req.url)
  })
  await run(responses, async client => {
    const first = once(client, 'data')
    const chunks = []
    client.on('data', data => chunks.push(data))
    const complete = once(client, 'end')
    client.write(get('first'))
    await first
    client.write('POST /body HTTP/1.1\r\nHost: sample.test\r\nContent-Length: 5\r\n\r\nhe')
    await new Promise(resolve => setImmediate(resolve))
    client.write('llo' + get('end'))
    await complete
    assert.deepEqual(seen, [['/first', ''], ['/body', 'hello'], ['/end', '']])
    const wire = Buffer.concat(chunks).toString()
    assert.match(wire, /\/firstHTTP\/1\.1 200 OK/)
    assert.match(wire, /\/bodyHTTP\/1\.1 200 OK/)
    assert.ok(wire.endsWith('/end'))
  })

  // 已复用连接升级后，首帧及套接字所有权交给新协议，不再受 HTTP 的空闲计时器约束。
  const upgrades = http.createServer((req, res) => res.end('first'))
  upgrades.once('upgrade', (req, peer, head) => {
    assert.equal(req.url, '/upgrade')
    assert.equal(head.toString(), 'hello')
    upgrades.closeAllConnections()
    peer.end('switched')
  })
  await run(upgrades, async client => {
    const first = once(client, 'data')
    const chunks = []
    client.on('data', chunk => chunks.push(chunk))
    const done = once(client, 'end')
    client.write(get('before'))
    await first
    client.write('GET /upgrade HTTP/1.1\r\nHost: sample.test\r\nConnection: Upgrade\r\nUpgrade: local\r\n\r\nhello')
    await done
    assert.ok(Buffer.concat(chunks).toString().endsWith('firstswitched'))
  })

  // 在复用后的连接中途终止请求体，不能把剩余字节误交给其他处理器。
  const cancelled = Promise.withResolvers()
  const notified = Promise.withResolvers()
  const incomplete = http.createServer((req, res) => {
    if (req.url === '/before') return res.end('one')
    req.on('error', () => {})
    req.once('aborted', () => cancelled.resolve(req))
    req.resume()
    notified.resolve()
  })
  await run(incomplete, async client => {
    const first = once(client, 'data')
    client.write(get('before'))
    await first
    client.write('POST /incomplete HTTP/1.1\r\nHost: unit.test\r\nContent-Length: 4\r\n\r\na')
    await notified.promise
    client.destroy()
    const incoming = await cancelled.promise
    assert.equal(incoming.complete, false)
    assert.equal(incoming.aborted, true)
  })

  // 第一条正常请求完成后，第二条超出该连接的报头上限，不能误派发为成功请求。
  let handled = 0
  const limited = http.createServer((req, res) => {
    handled++
    res.end('ready')
  })
  limited.maxHeadersCount = 2
  await run(limited, async client => {
    const ready = once(client, 'data')
    client.write(get('first'))
    await ready
    const failed = once(limited, 'clientError')
    client.write('GET /extra HTTP/1.1\r\nHost: sample.test\r\nX-One: 1\r\nX-Two: 2\r\n\r\n')
    const [error, socket] = await failed
    assert.equal(error.code, 'HPE_HEADER_OVERFLOW')
    assert.equal(handled, 1)
    socket.destroy()
  })

  // 多个报文共享一个输入块。每次只校验当前报头的字节数，重复提交不会累积套接字监听器。
  const many = http.createServer({ maxHeaderSize: 512 }, (req, res) => res.end(req.url + '!'))
  await run(many, async client => {
    const parts = []
    const end = once(client, 'end')
    client.on('data', bytes => parts.push(bytes))
    const requests = Array.from({ length: 30 }, (_, i) => get(i))
    requests.push('GET /last HTTP/1.1\r\nHost: sample.test\r\nConnection: close\r\n\r\n')
    client.write(requests.join(''))
    await end
    const data = Buffer.concat(parts).toString()
    assert.equal(data.match(/HTTP\/1\.1 200 OK/g).length, requests.length)
    assert.ok(data.endsWith('/last!'))
  })
} finally {
  fs.rmSync(dir, { force: true, recursive: true })
}
'ok'
