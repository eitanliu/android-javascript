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

// 在实际传输、取消和关闭时验证会话与流的只读状态，赋值不能改变后续协议事件。
function checkReadOnly(target, names) {
  for (const name of names) {
    const value = target[name]
    assert.equal(Object.hasOwn(target, name), false, name)
    let prototype = Object.getPrototypeOf(target)
    while (prototype && !Object.hasOwn(prototype, name)) prototype = Object.getPrototypeOf(prototype)
    const field = Object.getOwnPropertyDescriptor(prototype, name)
    assert.equal(typeof field.get, 'function', name)
    assert.equal(field.set, undefined, name)
    assert.equal(field.enumerable, false, name)
    assert.equal(field.configurable, true, name)
    assert.equal(Reflect.set(target, name, null), false, name)
    assert.throws(() => {
      'use strict'
      target[name] = null
    }, TypeError)
    assert.equal(target[name], value, name)
  }
}
const owner = http2.createServer()
for (const target of [owner, secure]) {
  assert.equal(target.setTimeout(-1), target)
  assert.equal(target.timeout, -1)
  assert.throws(() => target.setTimeout(0, null), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.equal(target.timeout, 0)
}
const [input, output] = duplexPair()
const incoming = once(owner, 'session')
owner.emit('connection', output)
const outgoing = http2.connect('http://unit.invalid', { createConnection: () => input })
const ready = once(outgoing, 'remoteSettings')
const [inbound] = await incoming
try {
  await ready
  checkReadOnly(inbound, ['server'])
  assert.equal(inbound.server, owner)
  for (const target of [outgoing, inbound]) {
    checkReadOnly(target, ['alpnProtocol', 'connecting', 'closed', 'destroyed', 'encrypted', 'type'])
    assert.equal(target.type, target === outgoing ? 1 : 0)
    assert.equal(target.alpnProtocol, 'h2c')
    assert.equal(target.encrypted, false)
    assert.equal(target.connecting, false)
    assert.equal(target.closed, false)
    assert.equal(target.destroyed, false)
  }
  const received = once(owner, 'stream')
  const local = outgoing.request({ ':method': 'POST' })
  const [remote] = await received
  for (const stream of [local, remote]) {
    checkReadOnly(stream, ['id', 'session', 'endAfterHeaders', 'aborted', 'rstCode',
      'sentHeaders', 'sentInfoHeaders', 'sentTrailers', 'bufferSize'])
    assert.equal(stream.session, stream === local ? outgoing : inbound)
    assert.equal(stream.id, 1)
    assert.equal(stream.endAfterHeaders, false)
    assert.equal(stream.aborted, false)
    assert.equal(stream.rstCode, 0)
  }
  for (const target of [outgoing, inbound, local, remote]) {
    assert.equal(target.setTimeout, outgoing.setTimeout)
    assert.equal(target.setTimeout.name, 'setStreamTimeout')
    const timeout = () => assert.fail('timeout')
    assert.equal(target.setTimeout(1000, timeout), target)
    assert.equal(target.timeout, 1000)
    assert.equal(target.listenerCount('timeout', timeout), 1)
    assert.equal(target.setTimeout(0, timeout), target)
    assert.equal(target.listenerCount('timeout', timeout), 0)
    assert.throws(() => target.setTimeout(0, null), { code: 'ERR_INVALID_ARG_TYPE' })
    assert.throws(() => target.setTimeout(-1), { code: 'ERR_OUT_OF_RANGE' })
    target.setTimeout(0)
  }
  const finished = Promise.all([once(local, 'close'), once(remote, 'close')])
  local.close(http2.constants.NGHTTP2_CANCEL)
  await finished
  for (const stream of [local, remote]) {
    assert.equal(stream.id, 1)
    assert.equal(stream.session, undefined)
    assert.equal(stream.aborted, true)
    assert.equal(stream.rstCode, http2.constants.NGHTTP2_CANCEL)
    assert.equal(stream.destroyed, true)
  }
  // 仅首个入站 HEADERS 的结束位决定 endAfterHeaders，响应头不能反向改写请求状态。
  const next = once(owner, 'stream')
  const get = outgoing.request()
  const [reply] = await next
  assert.equal(reply.endAfterHeaders, true)
  const done = Promise.all([once(get, 'close'), once(reply, 'close')])
  for (const stream of [get, reply]) stream.setTimeout(1000, () => assert.fail('stream timeout'))
  get.resume()
  reply.respond({ ':status': 204 }, { endStream: true })
  await done
  assert.equal(get.endAfterHeaders, false)
  for (const stream of [get, reply]) {
    assert.equal(stream.timeout, 0)
    assert.equal(stream.listenerCount('timeout'), 0)
  }
  const closed = once(inbound, 'close')
  inbound.setTimeout(1000, () => assert.fail('session timeout'))
  assert.equal(owner.close(), undefined)
  assert.equal(inbound.closed, true)
  await closed
  assert.equal(inbound.destroyed, true)
  assert.equal(inbound.timeout, 1000)
  assert.equal(inbound.listenerCount('timeout'), 0)
} finally {
  outgoing.destroy()
  inbound.destroy()
}

// 直接销毁与正常关闭有不同状态，未监听的明文服务异步释放报告关闭错误。
const [solo, other] = duplexPair()
const standalone = http2.performServerHandshake(solo)
assert.equal(standalone.server, undefined)
standalone.destroy()
assert.equal(standalone.closed, false)
assert.equal(standalone.destroyed, true)
other.destroy()
await assert.rejects(http2.createServer()[Symbol.asyncDispose](), { code: 'ERR_SERVER_NOT_RUNNING' })
'ok'
