const assert = require('node:assert/strict')
const http2 = require('node:http2')
const { duplexPair } = require('node:stream')
const { once } = require('node:events')
const { promisify } = require('node:util')

// 不监听端口也能核对安全服务端的初始化、超时和关闭错误。
const secure = http2.createSecureServer()
assert.equal(secure.listening, false)
assert.equal(secure.timeout, 0)
assert.equal(secure.setTimeout(599), secure)
assert.equal(secure.timeout, 599)
assert.equal((await new Promise(resolve => secure.close(resolve))).code, 'ERR_SERVER_NOT_RUNNING')

// 使用成对的双工流传输连接前言和协议帧。客户端必须使用调用方提供的流，不访问网络。
const [clientSide, serverSide] = duplexPair()
const server = http2.performServerHandshake(serverSide)
assert.throws(() => http2.performServerHandshake(serverSide), { code: 'ERR_HTTP2_SOCKET_BOUND' })
const serverReady = once(server, 'remoteSettings')
server.on('stream', (stream, headers) => {
  const chunks = []
  stream.on('data', chunk => chunks.push(chunk))
  stream.on('end', () => {
    stream.additionalHeaders({ ':status': 103, 'x-hint': 'soon' })
    stream.respond({ ':status': 200, 'x-path': headers[':path'] }, { waitForTrailers: true })
    stream.on('wantTrailers', () => stream.sendTrailers({ 'x-tail': 'done' }))
    stream.end(Buffer.concat(chunks))
  })
})

const connect = promisify(http2.connect)
assert.equal(connect, http2.connect[promisify.custom])
const client = await connect('http://unit.invalid', {
  createConnection: () => clientSide,
  settings: { initialWindowSize: 32768 },
})
try {
  await serverReady
  assert.equal(server.remoteSettings.initialWindowSize, 32768)
  assert.equal(client.alpnProtocol, 'h2c')
  assert.equal(client.type, http2.constants.NGHTTP2_SESSION_CLIENT)
  assert.equal(server.type, http2.constants.NGHTTP2_SESSION_SERVER)
  const settings = await new Promise((resolve, reject) => {
    client.settings({ maxConcurrentStreams: 4 }, (error, fields) => error ? reject(error) : resolve(fields))
  })
  assert.equal(settings.maxConcurrentStreams, 4)
  const reply = await new Promise((resolve, reject) => {
    client.ping(Buffer.from('abcdefgh'), (error, elapsed, data) => error ? reject(error) : resolve(data))
  })
  assert.equal(reply.toString(), 'abcdefgh')

  // 两条并发流都超过连接和单流的初始窗口，必须独立更新窗口才能完整收发。
  async function roundTrip(size, fill) {
    const data = Buffer.alloc(size, fill)
    const path = '/item/' + size
    const request = client.request({ ':path': path, ':method': 'POST', 'content-length': size })
    const chunks = []
    let status, hint, trailer, receivedPath
    request.on('response', headers => {
      status = headers[':status']
      receivedPath = headers['x-path']
    })
    request.on('headers', headers => { hint = headers[':status'] })
    request.on('trailers', headers => { trailer = headers['x-tail'] })
    request.on('data', chunk => chunks.push(chunk))
    const done = once(request, 'end')
    request.end(data)
    await done
    assert.deepEqual([hint, status, trailer, receivedPath], [103, 200, 'done', path])
    assert.deepEqual(Buffer.concat(chunks), data)
  }
  await Promise.all([roundTrip(196609, 65), roundTrip(98307, 66)])
  // 复位只取消当前流，会话仍然可以创建新请求。
  const next = once(server, 'stream')
  const cancelled = client.request({ ':path': '/cancel', ':method': 'POST' })
  const [inbound] = await next
  const stopped = once(inbound, 'close')
  cancelled.close(http2.constants.NGHTTP2_CANCEL)
  await stopped
  assert.equal(inbound.rstCode, http2.constants.NGHTTP2_CANCEL)
  await roundTrip(103, 67)
  const close = once(client, 'close')
  client.close()
  await close
} finally {
  client.destroy()
  server.destroy()
}

// 通过服务端公开的 connection 事件交付内存传输，验证兼容层请求、响应及尾部字段。
const [left, right] = duplexPair()
const service = http2.createServer((request, response) => {
  const chunks = []
  request.on('data', chunk => chunks.push(chunk))
  request.on('end', () => {
    response.writeHead(201, { 'x-path': request.url })
    response.addTrailers({ 'x-tail': 'yes' })
    response.end(Buffer.concat(chunks))
  })
})
let accepted
service.on('session', session => { accepted = session })
service.emit('connection', right)
const session = http2.connect('http://unit.invalid', { createConnection: () => left })
try {
  const request = session.request({ ':path': '/post', ':method': 'POST' })
  const data = Buffer.alloc(98534, 90)
  const chunks = []
  let headers, trailers
  request.on('response', fields => { headers = fields })
  request.on('trailers', fields => { trailers = fields })
  request.on('data', chunk => chunks.push(chunk))
  const done = once(request, 'end')
  request.end(data)
  await done
  assert.deepEqual(Buffer.concat(chunks), data)
  assert.equal(headers[':status'], 201)
  assert.equal(headers['x-path'], '/post')
  assert.equal(trailers['x-tail'], 'yes')
  const closed = once(session, 'close')
  session.close()
  await closed
} finally {
  session.destroy()
  accepted?.destroy()
}
'ok'
