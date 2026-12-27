import { METHODS, STATUS_CODES } from 'node:http'
import { constants as http2Constants } from 'node:http2'

// 监听器在真正的消息、连接池或服务实例上注册。使用独立 Symbol，避免覆盖协议事件。
async function listeners(require, Type, target) {
  const assert = require('node:assert/strict')
  const key = Symbol('entry')
  const record = []
  const append = value => record.push('append:' + value)
  const regular = value => record.push('on:' + value)
  const early = value => record.push('first:' + value)
  const single = value => record.push('once:' + value)
  const first = value => record.push('single:' + value)
  assert.ok(target instanceof Type)
  const limit = target.getMaxListeners()
  assert.equal(target.setMaxListeners(18), target)
  assert.equal(Type.getMaxListeners(target), 18)
  Type.setMaxListeners(19, target)
  assert.equal(target.getMaxListeners(), 19)
  assert.equal(target.addListener(key, append), target)
  assert.equal(target.on(key, regular), target)
  assert.equal(target.prependListener(key, early), target)
  assert.equal(target.once(key, single), target)
  assert.equal(target.prependOnceListener(key, first), target)
  const expected = [first, early, append, regular, single]
  assert.deepEqual(target.listeners(key), expected)
  assert.deepEqual(Type.getEventListeners(target, key), expected)
  assert.equal(target.rawListeners(key)[0].listener, first)
  assert.equal(target.listenerCount(key), 5)
  assert.equal(Type.listenerCount(target, key), 5)
  assert.ok(target.eventNames().includes(key))
  const delivered = Type.once(target, key)
  const queue = Type.on(target, key)
  try {
    assert.equal(target.emit(key, 'a'), true)
    assert.deepEqual(await delivered, ['a'])
    assert.deepEqual(await queue.next(), { value: ['a'], done: false })
  } finally {
    await queue.return()
  }
  assert.deepEqual(record, ['single:a', 'first:a', 'append:a', 'on:a', 'once:a'])
  assert.equal(target.removeListener(key, append), target)
  assert.equal(target.off(key, regular), target)
  assert.deepEqual(target.listeners(key), [early])
  assert.equal(target.removeAllListeners(key), target)
  assert.equal(target.emit(key), false)
  assert.equal(target.eventNames().includes(key), false)
  target.setMaxListeners(limit)

  const controller = new AbortController()
  let aborted = 0
  const subscription = Type.addAbortListener(controller.signal, () => aborted++)
  controller.abort()
  assert.equal(aborted, 1)
  subscription[Symbol.dispose]()
  const resource = new Type.EventEmitterAsyncResource({ name: 'MessageEvents' })
  try {
    Type.init.call(resource)
    const failure = new Error('local')
    const observed = []
    resource.on(Type.errorMonitor, error => observed.push(['monitor', error]))
    resource.once('error', error => observed.push(['handler', error]))
    resource.emit('error', failure)
    assert.deepEqual(observed, [['monitor', failure], ['handler', failure]])
  } finally {
    resource.emitDestroy()
  }
}

async function messages(require, check) {
  const assert = require('node:assert/strict')
  const http = require('node:http')
  const https = require('node:https')
  for (const api of [http, https]) {
    const agent = new api.Agent({ keepAlive: true, maxSockets: 3 })
    try {
      assert.equal(agent.keepAlive, true)
      assert.equal(agent.maxSockets, 3)
      assert.ok(agent.getName({ host: 'local.test', port: 1234 }).startsWith('local.test:1234:'))
      await check(require, api.Agent, agent)
    } finally {
      assert.equal(agent.destroy(), undefined)
    }
    const server = new api.Server()
    assert.equal(server.listening, false)
    assert.equal(server.address(), null)
    assert.equal(server.setTimeout(123), server)
    assert.equal(server.timeout, 123)
    assert.equal(await new Promise((resolve, reject) => {
      server.getConnections((error, count) => error ? reject(error) : resolve(count))
    }), 0)
    await check(require, api.Server, server)
    assert.equal(server.closeIdleConnections(), undefined)
    assert.equal(server.closeAllConnections(), undefined)
  }
  const incoming = new http.IncomingMessage(null)
  const outgoing = new http.OutgoingMessage()
  const response = new http.ServerResponse(incoming)
  await check(require, http.IncomingMessage, incoming)
  await check(require, http.OutgoingMessage, outgoing)
  await check(require, http.ServerResponse, response)
  return 'ok'
}

function fields(require, message, framed = false) {
  const assert = require('node:assert/strict')
  assert.equal(message.headersSent, false)
  assert.equal(message.writableEnded, false)
  assert.equal(message.writableFinished, false)
  assert.equal(message.writableObjectMode, false)
  assert.equal(message.writableLength, 0)
  assert.equal(message.writableNeedDrain, false)
  assert.ok(message.writableHighWaterMark > 0)
  assert.equal(message.writableCorked, 0)
  message.cork()
  assert.equal(message.writableCorked, 1)
  message.uncork()
  assert.equal(message.writableCorked, 0)
  if (!framed) {
    assert.equal(message.closed, false)
    assert.equal(message.errored, null)
    assert.equal(message.setHeaders(new Map([['X-Mapped', 'one']])), message)
    assert.equal(message.getHeader('x-mapped'), 'one')
    assert.ok(message.getRawHeaderNames().includes('X-Mapped'))
  }
  message.setHeader('X-Temporary', 'temp')
  assert.equal(message.hasHeader('x-temporary'), true)
  message.removeHeader('X-Temporary')
  assert.equal(message.hasHeader('x-temporary'), false)
  message.setHeader('X-Token', 'token')
  assert.ok(message.getHeaderNames().includes('x-token'))
  message.setHeader('Set-Cookie', 'a=1')
  message.appendHeader('set-cookie', 'b=2')
  assert.deepEqual(message.getHeader('SET-cookie'), ['a=1', 'b=2'])
  const copy = message.getHeaders()
  assert.equal(copy['x-token'], 'token')
  copy['x-token'] = 'modified'
  assert.equal(message.getHeader('x-token'), 'token')
}

// 客户端在提交前取消。服务端使用另一对内存流收发完整 HTTP 报文，不申请网络权限。
async function httpMessages(require, check, headers) {
  const assert = require('node:assert/strict')
  const http = require('node:http')
  const { duplexPair } = require('node:stream')
  const { once } = require('node:events')
  assert.equal(http.isValidHeaderName('X-Token'), true)
  assert.equal(http.isValidHeaderValue('value'), true)
  const outgoing = new http.OutgoingMessage()
  headers(require, outgoing)
  assert.equal(outgoing.socket, null)
  assert.equal(outgoing.connection, null)
  assert.equal(outgoing.addTrailers({ 'X-Trace': 'ready' }), undefined)
  const [left, right] = duplexPair()
  const req = new http.ClientRequest({ path: '/local', createConnection: () => left })
  try {
    const [socket] = await once(req, 'socket')
    assert.equal(socket, left)
    assert.equal(req.socket, left)
    assert.equal(req.connection, left)
    assert.equal(req.path, '/local')
    await check(require, http.ClientRequest, req)
    headers(require, req)
    const marker = new Error('cancelled')
    const error = once(req, 'error')
    assert.equal(req.destroy(marker), req)
    assert.equal((await error)[0], marker)
  } finally {
    left.destroy()
    right.destroy()
  }
  const [peer, transport] = duplexPair()
  const server = http.createServer()
  try {
    const ready = once(server, 'request')
    const chunks = []
    peer.on('data', chunk => chunks.push(chunk))
    const end = once(peer, 'end')
    assert.equal(server.emit('connection', transport), true)
    peer.write('POST /local HTTP/1.1\r\nHost: local.test\r\nConnection: close\r\n' +
      'X-Token: token\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\nContent-Length: 4\r\n\r\nping')
    const [msg, res] = await ready
    assert.ok(msg instanceof http.IncomingMessage)
    assert.equal(msg.headers['x-token'], 'token')
    assert.deepEqual(msg.headersDistinct['set-cookie'], ['a=1', 'b=2'])
    assert.equal(msg.connection, transport)
    assert.equal(msg.signal.aborted, false)
    const body = []
    for await (const chunk of msg) body.push(chunk)
    assert.equal(Buffer.concat(body).toString(), 'ping')
    assert.deepEqual(Object.keys(msg.trailers), [])
    assert.deepEqual(Object.keys(msg.trailersDistinct), [])
    assert.equal(res.socket, transport)
    assert.equal(res.connection, transport)
    res.detachSocket(transport)
    assert.equal(res.socket, null)
    res.assignSocket(transport)
    headers(require, res)
    assert.equal(res.statusCode, 200)
    assert.equal(res.statusMessage, undefined)
    res.setHeader('Content-Length', '5')
    assert.equal(res.writeHead(201, 'Created'), res)
    assert.equal(res.statusCode, 201)
    assert.equal(res.statusMessage, 'Created')
    assert.equal(res.headersSent, true)
    assert.equal(res.write('he'), true)
    assert.equal(res.end('llo'), res)
    assert.equal(res.writableEnded, true)
    await end
    const packet = Buffer.concat(chunks).toString()
    assert.match(packet, /^HTTP\/1\.1 201 Created/)
    assert.match(packet, /x-token: token/i)
    assert.ok(packet.endsWith('\r\n\r\nhello'))
  } finally {
    peer.destroy()
    transport.destroy()
  }
  return 'ok'
}

// 以真实 SETTINGS 和 HEADERS 帧取得服务端流，不替代响应发送、流控或关闭逻辑。
async function framedMessages(require, check, headers) {
  const assert = require('node:assert/strict')
  const h2 = require('node:http2')
  const { duplexPair } = require('node:stream')
  const { once } = require('node:events')
  assert.equal(h2.getDefaultSettings().initialWindowSize, 65535)
  const packed = h2.getPackedSettings({ initialWindowSize: 32768, maxConcurrentStreams: 3 })
  assert.deepEqual(h2.getUnpackedSettings(packed), { initialWindowSize: 32768, maxConcurrentStreams: 3 })
  const [left, right] = duplexPair()
  const server = h2.performServerHandshake(right)
  const client = h2.connect('http://local.test', { createConnection: () => left })
  try {
    const arrived = once(server, 'stream')
    const outbound = client.request({
      ':method': 'POST', ':path': '/submit', ':authority': 'local.test',
      'x-private': 'private', [h2.sensitiveHeaders]: ['x-private'],
    })
    const [stream, fields, , raw] = await arrived
    const req = new h2.Http2ServerRequest(stream, fields, {}, raw)
    const res = new h2.Http2ServerResponse(stream)
    await check(require, h2.Http2ServerRequest, req)
    await check(require, h2.Http2ServerResponse, res)
    assert.equal(req.stream, stream)
    assert.equal(req.headers[':path'], '/submit')
    assert.equal(req.headers['x-private'], 'private')
    assert.ok(req.headers[h2.sensitiveHeaders].includes('x-private'))
    assert.equal(req.rawHeaders, raw)
    assert.equal(req.method, 'POST')
    assert.equal(req.url, '/submit')
    assert.equal(req.scheme, 'http')
    assert.equal(req.authority, 'local.test')
    assert.equal(req.httpVersion, '2.0')
    assert.equal(req.httpVersionMajor, 2)
    assert.equal(req.httpVersionMinor, 0)
    assert.equal(req.socket, req.connection)
    assert.equal(res.stream, stream)
    assert.equal(res.socket, req.socket)
    assert.equal(res.connection, res.socket)
    assert.equal(res.sendDate, true)
    assert.equal(res.statusCode, 200)
    const data = once(req, 'data')
    const ended = once(req, 'end')
    outbound.end('ping')
    assert.equal(String((await data)[0]), 'ping')
    await ended
    assert.equal(req.aborted, false)
    assert.equal(req.complete, true)
    assert.deepEqual(Object.keys(req.trailers), [])
    assert.deepEqual(req.rawTrailers, [])
    headers(require, res, true)
    const reply = once(outbound, 'response')
    const trailers = once(outbound, 'trailers')
    const result = []
    outbound.on('data', chunk => result.push(chunk))
    const end = once(outbound, 'end')
    res.setTrailer('x-one', 'first')
    res.addTrailers({ 'x-two': 'second' })
    assert.equal(res.writeHead(202), res)
    assert.equal(res.headersSent, true)
    assert.equal(res.write('po'), true)
    res.end('ng')
    assert.equal(res.finished, true)
    assert.equal(res.writableEnded, true)
    const [received] = await reply
    assert.equal(received[':status'], 202)
    assert.equal(received['x-token'], 'token')
    assert.deepEqual(received['set-cookie'], ['a=1', 'b=2'])
    const [tail] = await trailers
    assert.equal(tail['x-one'], 'first')
    assert.equal(tail['x-two'], 'second')
    await end
    assert.equal(Buffer.concat(result).toString(), 'pong')
  } finally {
    client.destroy()
    server.destroy()
  }
  return 'ok'
}

// 经 HTTP 类型自身的静态入口派发捕获的拒绝。每次单独恢复全局默认值。
async function defaults(require) {
  const assert = require('node:assert/strict')
  const http = require('node:http')
  const https = require('node:https')
  const h2 = require('node:http2')
  for (const Type of [
    http.Agent, http.Server, https.Agent, https.Server, http.ClientRequest, http.IncomingMessage,
    http.OutgoingMessage, http.ServerResponse, h2.Http2ServerRequest, h2.Http2ServerResponse,
  ]) {
    const count = Type.defaultMaxListeners
    const capture = Type.captureRejections
    try {
      Type.defaultMaxListeners = 29
      Type.captureRejections = true
      const instance = new Type.EventEmitter()
      assert.equal(instance.getMaxListeners(), 29)
      const reason = new Error('request failed')
      const delivered = new Promise(resolve => {
        instance[Type.captureRejectionSymbol] = (error, name, value) => resolve([error, name, value])
      })
      instance.on('request', async () => { throw reason })
      assert.equal(instance.emit('request', 17), true)
      assert.deepEqual(await delivered, [reason, 'request', 17])
    } finally {
      Type.captureRejections = capture
      Type.defaultMaxListeners = count
    }
  }
  return 'ok'
}

async function streamTools(require) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const http = require('node:http')
  const h2 = require('node:http2')
  for (const Type of [
    http.IncomingMessage, http.OutgoingMessage, http.ClientRequest, http.ServerResponse,
    h2.Http2ServerRequest, h2.Http2ServerResponse,
  ]) {
    const base = new Type.Stream()
    const ready = once(base, 'ready')
    base.emit('ready', 5)
    assert.deepEqual(await ready, [5])
    const prior = Type.getDefaultHighWaterMark(false)
    try {
      Type.setDefaultHighWaterMark(false, 1503)
      const duplex = new Type.Duplex({
        read() { this.push(null) },
        write(data, encoding, done) { done() },
      })
      assert.equal(duplex.readableHighWaterMark, 1503)
      assert.equal(duplex.writableHighWaterMark, 1503)
      assert.equal(Type.isDestroyed(duplex), false)
      assert.equal(Type.isReadable(duplex), true)
      assert.equal(Type.isWritable(duplex), true)
      const controller = new AbortController()
      const failed = once(duplex, 'error')
      assert.equal(Type.addAbortSignal(controller.signal, duplex), duplex)
      controller.abort()
      assert.equal((await failed)[0].code, 'ABORT_ERR')
      assert.equal(Type.isErrored(duplex), true)
      assert.equal(Type.isDestroyed(duplex), true)
    } finally {
      Type.setDefaultHighWaterMark(false, prior)
    }
    const input = new Type.Readable({
      read() {
        this.push('node')
        this.push(null)
      },
    })
    assert.equal(Type.isDisturbed(input), false)
    const uppercase = new Type.Transform({
      transform(data, encoding, done) {
        done(null, data.toString().toUpperCase())
      },
    })
    const parts = []
    const sink = new Type.Writable({
      write(data, encoding, done) {
        parts.push(data.toString())
        done()
      },
    })
    const finished = new Promise((resolve, reject) => {
      Type.finished(sink, error => error ? reject(error) : resolve())
    })
    await new Promise((resolve, reject) => {
      const result = Type.pipeline(input, uppercase, sink, error => error ? reject(error) : resolve())
      assert.equal(result, sink)
    })
    await finished
    assert.deepEqual(parts, ['NODE'])
    assert.equal(Type.isDisturbed(input), true)
    const combined = Type.compose(new Type.PassThrough(), new Type.PassThrough())
    const complete = Type.promises.finished(combined)
    const first = once(combined, 'data')
    combined.end('echo')
    assert.equal((await first)[0].toString(), 'echo')
    await complete
    const [writer, reader] = Type.duplexPair()
    const seen = once(reader, 'data')
    writer.write('pair')
    assert.equal((await seen)[0].toString(), 'pair')
    const failure = once(reader, 'error')
    const peerClosed = once(writer, 'close')
    Type.destroy(reader)
    assert.equal(Type.isDestroyed(reader), true)
    assert.equal((await failure)[0].code, 'ABORT_ERR')
    await peerClosed
    assert.equal(Type.isDestroyed(writer), true)
    assert.equal(Type.isErrored(writer), false)
    const [a, b] = Type.duplexPair()
    const end = once(b, 'end')
    b.resume()
    a.destroy()
    await end
    assert.equal(b.destroyed, false)
    b.destroy()
  }
  return 'ok'
}

async function readTools(require) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  for (const Type of [require('node:http').IncomingMessage, require('node:http2').Http2ServerRequest]) {
    const input = Type.from([Buffer.from('bridge')], { objectMode: false })
    const output = Type.fromWeb(Type.toWeb(input))
    const chunks = []
    for await (const chunk of output) chunks.push(chunk)
    assert.equal(Buffer.concat(chunks).toString(), 'bridge')
    const source = new Type.PassThrough()
    const state = new Type.ReadableState({ highWaterMark: 43 }, source)
    assert.equal(state.highWaterMark, 43)
    const wrapped = Type.wrap(source)
    const data = once(wrapped, 'data')
    const ended = once(wrapped, 'end')
    source.end('wrapped')
    assert.equal((await data)[0].toString(), 'wrapped')
    await ended
  }
  return 'ok'
}

// HTTP/1 在公开消息缓冲区中投递数据，HTTP/2 正文走已握手的双工流。每个消费方法都从独立请求开始。
async function reads(require, framed) {
  const assert = require('node:assert/strict')
  const http = require('node:http')
  const h2 = require('node:http2')
  const { duplexPair, PassThrough } = require('node:stream')
  const { once } = require('node:events')
  let server, client
  if (framed) {
    const [left, right] = duplexPair()
    server = h2.performServerHandshake(right)
    client = h2.connect('http://local.test', { createConnection: () => left })
  }
  async function source(feed = true) {
    let req
    if (framed) {
      const arrived = once(server, 'stream')
      const output = client.request({ ':method': 'POST', ':path': '/read' })
      const [stream, fields, , raw] = await arrived
      req = new h2.Http2ServerRequest(stream, fields, {}, raw)
      if (feed) output.end('abc')
    } else {
      req = new http.IncomingMessage(null)
      if (feed) {
        req.push(Buffer.from('abc'))
        req.push(null)
      }
    }
    assert.equal(req.setEncoding('utf8'), req)
    return req
  }
  try {
    assert.deepEqual(await (await source()).toArray(), ['abc'])
    assert.deepEqual(await (await source()).map(text => text.toUpperCase()).toArray(), ['ABC'])
    assert.deepEqual(await (await source()).filter(text => text === 'abc').toArray(), ['abc'])
    assert.deepEqual(await (await source()).flatMap(text => [text, text.length]).toArray(), ['abc', 3])
    assert.deepEqual(await (await source()).drop(1).toArray(), [])
    assert.deepEqual(await (await source()).take(1).toArray(), ['abc'])
    assert.equal(await (await source()).every(item => item.length === 3), true)
    assert.equal(await (await source()).some(item => item.startsWith('a')), true)
    assert.equal(await (await source()).find(item => item.endsWith('c')), 'abc')
    assert.equal(await (await source()).reduce((total, item) => total + item.length, 2), 5)
    const collected = []
    await (await source()).forEach(item => collected.push(item))
    assert.deepEqual(collected, ['abc'])
    const iterator = (await source()).iterator()
    assert.deepEqual(await iterator.next(), { value: 'abc', done: false })
    assert.equal((await iterator.next()).done, true)
    const iterable = await source()
    let value = ''
    for await (const chunk of iterable) value += chunk
    assert.equal(value, 'abc')
    assert.equal(iterable.readableEnded, true)

    const req = await source(false)
    assert.equal(req.readable, true)
    assert.equal(req.readableDidRead, false)
    assert.equal(req.readableAborted, false)
    assert.equal(req.readableObjectMode, false)
    assert.equal(req.readableEncoding, 'utf8')
    assert.equal(req.closed, false)
    assert.equal(req.errored, null)
    assert.ok(req.readableHighWaterMark > 0)
    assert.equal(req.pause(), req)
    assert.equal(req.isPaused(), true)
    assert.equal(req.readableFlowing, false)
    assert.equal(req.push('bc'), true)
    assert.equal(req.unshift('a'), true)
    assert.equal(req.readableLength, 3)
    assert.deepEqual(req.readableBuffer, ['a', 'bc'])
    assert.equal(req.read(2), 'ab')
    assert.equal(req.readableDidRead, true)
    assert.equal(req.readableLength, 1)
    const sink = new PassThrough()
    const received = once(sink, 'data')
    assert.equal(req.pipe(sink), sink)
    assert.equal(req.resume(), req)
    assert.equal((await received)[0].toString(), 'c')
    assert.equal(req.unpipe(sink), req)
    sink.destroy()
    req.destroy()
    assert.equal(req.destroyed, true)
    const wrapped = await source(false)
    const inlet = new PassThrough()
    assert.equal(wrapped.wrap(inlet), wrapped)
    const data = once(wrapped, 'data')
    inlet.end('direct')
    assert.equal((await data)[0], 'direct')
    wrapped.destroy()
    const disposable = await source(false)
    assert.throws(() => disposable[Symbol.for('Stream.toAsyncStreamable')](), { code: 'ERR_STREAM_ITER_MISSING_FLAG' })
    await disposable[Symbol.asyncDispose]()
    assert.equal(disposable.destroyed, true)
    assert.equal(disposable.readableAborted, true)
    const rejected = await source(false)
    const failed = once(rejected, 'error')
    const reason = new Error('read failure')
    rejected[require('node:events').captureRejectionSymbol](reason, 'readable')
    assert.equal((await failed)[0], reason)
    assert.equal(rejected.destroyed, true)
  } finally {
    client?.destroy()
    server?.destroy()
  }
  return 'ok'
}

// 先缓冲一个临时响应，再交付双工流，验证报文顺序与末尾的分块预告字段。
async function information(require) {
  const assert = require('node:assert/strict')
  const http = require('node:http')
  const { duplexPair } = require('node:stream')
  const { once } = require('node:events')
  const [left, right] = duplexPair()
  const input = new http.IncomingMessage(left)
  input.method = 'GET'
  input.httpVersionMajor = 1
  input.httpVersionMinor = 1
  const res = new http.ServerResponse(input)
  const chunks = []
  right.on('data', bytes => chunks.push(bytes))
  const end = once(right, 'end')
  try {
    assert.throws(() => res.writeInformation(101), { code: 'ERR_HTTP_INVALID_STATUS_CODE' })
    assert.throws(() => res.writeInformation(200), { code: 'ERR_OUT_OF_RANGE' })
    assert.throws(() => res.writeInformation(103, ['odd']), { code: 'ERR_INVALID_ARG_VALUE' })
    assert.throws(() => res.writeEarlyHints({ link: 'invalid' }), { code: 'ERR_INVALID_ARG_VALUE' })
    const callbacks = []
    res.writeContinue(() => callbacks.push(100))
    assert.deepEqual(callbacks, [])
    assert.equal(res.writableLength, Buffer.byteLength('HTTP/1.1 100 Continue\r\n\r\n'))
    res.assignSocket(left)
    res.writeProcessing(() => callbacks.push(102))
    assert.equal(res.writeInformation(103, ['X-Item', 'a', 'X-Item', 'b'], () => callbacks.push(103)), true)
    assert.equal(res.writeInformation(103, [['X-Item', 'c']], () => callbacks.push(104)), true)
    res.writeEarlyHints({})
    res.writeEarlyHints({ link: [] })
    res.writeEarlyHints({ link: ['</one>; rel=preload', '</two>; rel=preload'], 'x-local': '1' }, () => callbacks.push(105))
    assert.equal(res.headersSent, false)
    res.setHeader('Trailer', 'x-trace')
    res.setHeader('Transfer-Encoding', 'chunked')
    assert.equal(res.writeHeader(200), res)
    assert.throws(() => res.writeInformation(102), { code: 'ERR_HTTP_HEADERS_SENT' })
    res.addTrailers({ 'x-trace': 'finished' })
    const finished = once(res, 'finish')
    res.end('ok')
    await finished
    if (!left.writableEnded) left.end()
    await end
    assert.deepEqual(callbacks, [100, 102, 103, 104, 105])
    const data = Buffer.concat(chunks).toString()
    assert.deepEqual(data.split('\r\n\r\n').slice(0, 5), [
      'HTTP/1.1 100 Continue',
      'HTTP/1.1 102 Processing',
      'HTTP/1.1 103 Early Hints\r\nX-Item: a\r\nX-Item: b',
      'HTTP/1.1 103 Early Hints\r\nX-Item: c',
      'HTTP/1.1 103 Early Hints\r\nLink: </one>; rel=preload, </two>; rel=preload\r\nx-local: 1',
    ])
    assert.match(data, /HTTP\/1\.1 200 OK/)
    assert.ok(data.endsWith('2\r\nok\r\n0\r\nx-trace: finished\r\n\r\n'))
  } finally {
    left.destroy()
    right.destroy()
  }
  return 'ok'
}

async function frameInformation(require) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const h2 = require('node:http2')
  const [left, right] = require('node:stream').duplexPair()
  const server = h2.performServerHandshake(right)
  const client = h2.connect('http://local.test', { createConnection: () => left })
  try {
    const next = once(server, 'stream')
    const message = client.request({ ':path': '/start' })
    const statuses = []
    message.on('headers', fields => statuses.push([fields[':status'], fields.link]))
    const reply = once(message, 'response')
    const complete = once(message, 'end')
    message.resume()
    const [stream, fields, , raw] = await next
    const incoming = new h2.Http2ServerRequest(stream, fields, {}, raw)
    const outgoing = new h2.Http2ServerResponse(stream)
    assert.equal(incoming.setTimeout(0), incoming)
    assert.equal(outgoing.setTimeout(0), undefined)
    incoming.resume()
    const warnings = []
    function warning(event) {
      if (event.name === 'UnsupportedWarning') warnings.push(event.message)
    }
    process.on('warning', warning)
    try {
      assert.equal(outgoing.statusMessage, '')
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(warnings.length, 1)
      outgoing.statusMessage = 'ignored'
      assert.equal(outgoing.statusMessage, '')
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(warnings, ['Status message is not supported by HTTP/2 (RFC7540 8.1.2.4)'])
    } finally {
      process.off('warning', warning)
    }
    assert.equal(outgoing.writeContinue(), true)
    assert.equal(outgoing.writeInformation(102, { 'x-stage': 'work' }), true)
    assert.equal(outgoing.writeEarlyHints({ link: '</next>; rel=preload' }), true)
    const pushed = once(client, 'stream')
    const response = await new Promise((resolve, reject) => {
      outgoing.createPushResponse({ ':path': '/next' }, (error, value) => error ? reject(error) : resolve(value))
    })
    const [streamed, promised] = await pushed
    assert.equal(promised[':path'], '/next')
    assert.ok(response instanceof h2.Http2ServerResponse)
    const data = []
    streamed.on('data', chunk => data.push(chunk))
    const pushedEnd = once(streamed, 'end')
    response.end('next')
    await pushedEnd
    assert.equal(Buffer.concat(data).toString(), 'next')
    outgoing.flushHeaders()
    assert.equal(outgoing.headersSent, true)
    assert.equal((await reply)[0][':status'], 200)
    outgoing.end()
    await complete
    assert.deepEqual(statuses, [[100, undefined], [102, undefined], [103, '</next>; rel=preload']])
  } finally {
    client.destroy()
    server.destroy()
  }
  return 'ok'
}

// 使用事件对象本身进行派发，记录派发期间和派发结束后的目标、阶段和传播状态。
function webEvents(require) {
  const assert = require('node:assert/strict')
  const http = require('node:http')
  for (const Type of [http.CloseEvent, http.MessageEvent]) {
    const event = new Type('first')
    assert.equal(event.type, 'first')
    assert.ok(Number.isFinite(event.timeStamp))
    assert.equal(event.initEvent('second', false, true), undefined)
    assert.equal(event.type, 'second')
    const target = new EventTarget()
    const observed = []
    target.addEventListener('second', data => {
      observed.push(data.target === target, data.currentTarget === target, data.srcElement === target)
      observed.push(data.eventPhase, data.composedPath().length, data.cancelBubble)
      data.stopPropagation()
      observed.push(data.cancelBubble)
      data.stopImmediatePropagation()
    })
    target.addEventListener('second', () => observed.push('unexpected'))
    assert.equal(target.dispatchEvent(event), true)
    assert.deepEqual(observed, [true, true, true, 2, 1, false, true])
    assert.equal(event.target, target)
    assert.equal(event.currentTarget, null)
    assert.equal(event.eventPhase, 0)
    assert.deepEqual(event.composedPath(), [])
    const { inspect } = require('node:util')
    const summary = event[inspect.custom](2, {}, inspect)
    assert.ok(summary.includes(Type.name + ' {'))
    assert.ok(summary.includes("type: 'second'"))
  }
  return 'ok'
}

// 只在未监听的服务上更新 TLS 配置，不传出密钥，也不据此推断已完成握手。
function configuration(require) {
  const assert = require('node:assert/strict')
  const http = require('node:http')
  const https = require('node:https')
  const plain = http.globalAgent
  assert.equal(http.maxHeaderSize, 16384)
  const secure = https.globalAgent
  const proxy = 'http://127.0.0.1:8080'
  const restore = http.setGlobalProxyFromEnv({ HTTP_PROXY: proxy, HTTPS_PROXY: proxy })
  try {
    assert.notEqual(http.globalAgent, plain)
    assert.notEqual(https.globalAgent, secure)
    assert.equal(http.globalAgent.options.proxyEnv.HTTP_PROXY, proxy)
    assert.equal(https.globalAgent.options.proxyEnv.HTTPS_PROXY, proxy)
  } finally {
    restore()
  }
  assert.equal(http.globalAgent, plain)
  assert.equal(https.globalAgent, secure)
  assert.throws(() => http.setMaxIdleHTTPParsers(0), { code: 'ERR_OUT_OF_RANGE' })
  assert.equal(http.setMaxIdleHTTPParsers(8), undefined)
  const server = https.createServer()
  assert.ok(server instanceof https.Server)
  assert.equal(server.listening, false)
  const first = server.getTicketKeys()
  assert.ok(Buffer.isBuffer(first))
  assert.equal(first.length, 48)
  const second = https.createServer().getTicketKeys()
  assert.equal(server.setTicketKeys(second), undefined)
  assert.ok(server.getTicketKeys().equals(second))
  second.fill(0)
  assert.ok(!server.getTicketKeys().equals(second))
  assert.equal(server.setSecureContext({ ticketKeys: first }), undefined)
  assert.ok(server.getTicketKeys().equals(first))
  assert.throws(() => server.addContext('', {}), { code: 'ERR_TLS_REQUIRED_SERVER_NAME' })
  assert.equal(server.addContext('local.test', { minVersion: 'TLSv1.2' }), undefined)
  return 'ok'
}

async function cancellation(require) {
  const assert = require('node:assert/strict')
  const http = require('node:http')
  const https = require('node:https')
  const { once } = require('node:events')
  const { Socket } = require('node:net')
  // 连接提供者延迟交付。get 自动结束写端，request 还可追加字段，取消后到达的套接字应释放。
  for (const api of [http, https]) {
    for (const name of ['get', 'request']) {
      let complete
      const req = api[name]({
        path: '/deferred',
        createConnection(options, callback) {
          complete = callback
        },
      })
      assert.equal(req.path, '/deferred')
      assert.equal(typeof complete, 'function')
      assert.equal(req.writableEnded, name === 'get')
      if (name === 'request') {
        assert.equal(req.addTrailers({ 'x-final': 'result' }), undefined)
        const callback = () => {}
        assert.equal(req.setTimeout(100, callback), req)
        assert.ok(req.listeners('timeout').includes(callback))
        req.clearTimeout()
        req.off('timeout', callback)
      }
      const events = []
      req.on('socket', () => events.push('socket'))
      req.on('abort', () => events.push('abort'))
      const cancelled = once(req, 'abort')
      const released = once(req, 'close')
      req.on('close', () => events.push('close'))
      req.abort()
      assert.equal(req.aborted, true)
      assert.equal(req.destroyed, true)
      assert.equal(req.closed, false)
      await cancelled
      assert.equal(req.closed, false)
      const socket = new Socket()
      socket.on('close', () => events.push('peer-close'))
      complete(null, socket)
      assert.equal(req.socket, null)
      await released
      assert.equal(req.socket, null)
      assert.equal(req.closed, true)
      assert.equal(socket.destroyed, true)
      assert.deepEqual(events, ['abort', 'peer-close', 'close'])
    }
    // 普通 destroy、携带原因的 destroy 和已经安排交付的 abort 走不同的事件分支。
    for (const mode of ['destroy', 'error', 'abort-in-tick', 'early-error', 'connected']) {
      let deliver
      const req = api.request({ createConnection(options, callback) { deliver = callback } })
      const peer = new Socket()
      const reason = new Error('test failure')
      const events = []
      const closed = new Promise(resolve => req.once('close', resolve))
      req.on('socket', value => {
        assert.equal(value, peer)
        assert.equal(req.socket, peer)
        events.push('socket')
      })
      req.on('abort', () => events.push('abort'))
      req.on('error', error => {
        assert.equal(req.closed, false)
        if (mode === 'error' || mode === 'early-error') assert.equal(error, reason)
        else assert.equal(error.code, 'ECONNRESET')
        events.push('error')
      })
      peer.on('error', error => {
        assert.equal(error, reason)
        events.push('peer-error')
      })
      peer.on('close', () => events.push('peer-close'))
      if (mode === 'destroy' || mode === 'error') req.destroy(mode === 'error' ? reason : undefined)
      deliver(null, peer)
      assert.equal(req.socket, null)
      if (mode === 'abort-in-tick') req.abort()
      if (mode === 'early-error') peer.emit('error', reason)
      if (mode === 'connected') {
        await once(req, 'socket')
        req.abort()
      }
      await closed
      assert.equal(req.closed, true)
      assert.equal(req.destroyed, true)
      assert.equal(req.socket, ['connected', 'early-error'].includes(mode) ? peer : null)
      assert.deepEqual(events, {
        destroy: ['peer-close', 'error'],
        error: ['peer-error', 'error', 'peer-close'],
        'abort-in-tick': ['abort', 'peer-close'],
        'early-error': ['peer-error', 'error', 'socket', 'peer-close'],
        connected: ['socket', 'abort', 'peer-close', 'error'],
      }[mode])
    }
  }
  const socket = new Socket()
  try {
    const incoming = new http.IncomingMessage(socket)
    for (const message of [incoming, new http.ServerResponse(incoming), new http.OutgoingMessage()]) {
      const timeout = () => {}
      assert.equal(message.setTimeout(0, timeout), message)
      assert.ok(message.listeners('timeout').includes(timeout))
      message.off('timeout', timeout)
    }
  } finally {
    socket.destroy()
  }
  return 'ok'
}

// 通过自定义连接提供者交付本次创建的套接字。验证代理的登记、借用和移除，不连接网络。
async function agentSockets(require) {
  const assert = require('node:assert/strict')
  const http = require('node:http')
  const https = require('node:https')
  const { once } = require('node:events')
  const { Socket } = require('node:net')
  const { TLSSocket } = require('node:tls')
  for (const api of [http, https]) {
    const agent = new api.Agent({ keepAlive: true, timeout: 2500 })
    const options = { host: 'local.test', port: agent.defaultPort, servername: 'local.test' }
    const socket = api === http ? new Socket() : new TLSSocket()
    let pending = false
    const req = api.request({ ...options, createConnection() { pending = true } })
    assert.equal(pending, true)
    agent.createConnection = () => socket
    try {
      const supplied = await new Promise((resolve, reject) => {
        agent.createSocket(req, options, (error, entry) => error ? reject(error) : resolve(entry))
      })
      assert.equal(supplied, socket)
      const pool = agent.getName(options)
      assert.deepEqual(agent.sockets[pool], [socket])
      assert.equal(agent.keepSocketAlive(socket), true)
      assert.equal(socket.timeout, 2500)
      assert.equal(req.reusedSocket, false)
      agent.reuseSocket(socket, req)
      assert.equal(req.reusedSocket, true)
      const acquired = once(req, 'socket')
      req.onSocket(socket)
      assert.equal((await acquired)[0], socket)
      assert.equal(req.socket, socket)
      agent.removeSocket(socket, options)
      assert.equal(agent.sockets[pool], undefined)
      const marker = new Error('release')
      const failed = once(req, 'error')
      req.destroy(marker)
      assert.equal((await failed)[0], marker)
    } finally {
      req.destroy()
      socket.destroy()
      agent.destroy()
    }
    // 另一个 Agent 接入尚未取得连接的真实 ClientRequest 时，应交付该 Agent 创建的套接字。
    const other = new api.Agent()
    const replacement = api === http ? new Socket() : new TLSSocket()
    pending = false
    const request = api.request({ ...options, createConnection() { pending = true } })
    assert.equal(pending, true)
    let assigned = 0
    other.createConnection = () => {
      assigned++
      return replacement
    }
    try {
      const connected = once(request, 'socket')
      assert.equal(other.addRequest(request, options), undefined)
      assert.equal(assigned, 1)
      assert.equal((await connected)[0], replacement)
      assert.equal(request.socket, replacement)
      const error = new Error('cancel assignment')
      const failed = once(request, 'error')
      request.destroy(error)
      assert.equal((await failed)[0], error)
    } finally {
      other.destroy()
      request.destroy()
      replacement.destroy()
    }
  }
  return 'ok'
}

// 各模式只在单独授权的回环临时端口上启动和停止监听器，不建立客户连接。
async function listen(require, secure) {
  const assert = require('node:assert/strict')
  const api = secure ? require('node:https') : require('node:http')
  const { once, captureRejectionSymbol } = require('node:events')
  const active = () => process.getActiveResourcesInfo().filter(name => name === 'TCPServerWrap').length
  for (const dispose of [false, true]) {
    const count = active()
    const server = api.createServer()
    try {
      const ready = once(server, 'listening')
      assert.equal(server.listen(0, '127.0.0.1'), server)
      await ready
      assert.equal(server.listening, true)
      const address = server.address()
      assert.equal(address.address, '127.0.0.1')
      assert.equal(address.family, 'IPv4')
      assert.ok(address.port > 0)
      assert.equal(active(), count + 1)
      assert.equal(server.unref(), server)
      assert.equal(active(), count)
      assert.equal(server.ref(), server)
      assert.equal(active(), count + 1)
      const error = new Error('listener')
      const reported = once(server, 'error')
      server[captureRejectionSymbol](error, 'local')
      assert.equal((await reported)[0], error)
      const closed = once(server, 'close')
      if (dispose) await server[Symbol.asyncDispose]()
      else assert.equal(server.close(), server)
      await closed
      assert.equal(server.listening, false)
      assert.equal(server.address(), null)
      await new Promise(resolve => setImmediate(resolve))
    } finally {
      if (server.listening) server.close()
    }
  }
  return 'ok'
}

// 已绑定套接字的响应只把错误交给套接字。直接销毁与拒绝处理均不能丢失关闭事件。
async function releaseMessages(require) {
  const assert = require('node:assert/strict')
  const { Socket } = require('node:net')
  const { once, captureRejectionSymbol } = require('node:events')
  const { ClientRequest, OutgoingMessage, ServerResponse, IncomingMessage } = require('node:http')
  const reason = new Error('write failed')
  for (const Type of [OutgoingMessage, ServerResponse, IncomingMessage]) {
    const socket = new Socket()
    const msg = Type === ServerResponse ? new Type(new IncomingMessage(socket)) :
      Type === IncomingMessage ? new Type(socket) : new Type()
    if (Type === ServerResponse) msg.assignSocket(socket)
    if (Type === OutgoingMessage) msg.socket = socket
    const observed = []
    socket.on('error', error => observed.push(['socket', error]))
    msg.on('error', error => observed.push(['message', error]))
    msg.on('close', () => observed.push(['closed']))
    try {
      msg[captureRejectionSymbol](reason, 'request')
      assert.equal(socket.destroyed, true)
      assert.equal(msg.destroyed, true)
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(msg.errored, reason)
      const expected = [['socket', reason]]
      if (Type === IncomingMessage) expected.push(['message', reason])
      if (Type !== OutgoingMessage) expected.push(['closed'])
      assert.deepEqual(observed, expected)
      assert.equal(msg.closed, Type !== OutgoingMessage)
    } finally {
      socket.destroy()
    }
  }
  const response = new ServerResponse(new IncomingMessage(null))
  const closed = once(response, 'close')
  assert.equal(response.destroy(reason), response)
  await closed
  assert.equal(response.closed, true)
  assert.equal(response.errored, reason)
  const req = new ClientRequest({ createConnection: () => new Socket() })
  await once(req, 'socket')
  const error = once(req, 'error')
  req[captureRejectionSymbol](reason, 'response')
  assert.equal((await error)[0], reason)
  assert.equal(req.destroyed, true)
  return 'ok'
}

async function releaseFrames(require) {
  const assert = require('node:assert/strict')
  const h2 = require('node:http2')
  const { once } = require('node:events')
  const { PassThrough, duplexPair } = require('node:stream')
  const [left, right] = duplexPair()
  const server = h2.performServerHandshake(right)
  const client = h2.connect('http://local.test', { createConnection: () => left })
  try {
    const arrived = once(server, 'stream')
    const outbound = client.request({ ':path': '/' })
    const [stream] = await arrived
    const response = new h2.Http2ServerResponse(stream)
    const sink = new PassThrough()
    const attached = once(sink, 'pipe')
    const closed = once(sink, 'close')
    assert.equal(response.pipe(sink), sink)
    assert.equal((await attached)[0], response)
    response.destroy()
    await closed
    assert.equal(sink.destroyed, true)
    assert.equal(stream.destroyed, true)
    outbound.destroy()
  } finally {
    client.destroy()
    server.destroy()
  }
  return 'ok'
}

// 值、构造器继承链和命名空间单独验证，不把对象身份算成调用。
async function publicData(require, expected) {
  const assert = require('node:assert/strict')
  const events = require('node:events')
  const streams = require('node:stream')
  const http = require('node:http')
  const https = require('node:https')
  const h2 = require('node:http2')
  const namespaces = [await import('node:http'), await import('node:https'), await import('node:http2')]
  for (const [index, api] of [http, https, h2].entries()) {
    const namespace = namespaces[index]
    assert.equal(namespace.default, api)
    for (const name of Object.keys(api)) assert.equal(namespace[name], api[name])
  }
  assert.deepEqual(http.METHODS, expected.methods)
  assert.deepEqual(http.STATUS_CODES, expected.status)
  assert.equal(Object.getPrototypeOf(h2.constants), Object.prototype)
  assert.equal(Object.keys(h2.constants).length, expected.enumerable)
  assert.equal(Object.getOwnPropertyNames(h2.constants).length, expected.all)
  assert.equal(Object.getOwnPropertyDescriptor(h2.constants, 'NGHTTP2_HCAT_REQUEST').enumerable, false)
  assert.equal(h2.sensitiveHeaders.description, 'sensitiveHeaders')
  for (const api of [http, https]) {
    assert.ok(api.globalAgent instanceof api.Agent)
    assert.equal(api.globalAgent.defaultPort, api === http ? 80 : 443)
    assert.equal(api.globalAgent.protocol, api === http ? 'http:' : 'https:')
    assert.equal(api.Agent.defaultMaxSockets, Infinity)
  }
  for (const [Type, Parent] of [
    [http.Agent, events.EventEmitter], [https.Agent, http.Agent],
    [http.Server, require('node:net').Server], [https.Server, require('node:tls').Server],
    [http.IncomingMessage, streams.Readable], [http.OutgoingMessage, streams.Stream],
    [http.ClientRequest, http.OutgoingMessage], [http.ServerResponse, http.OutgoingMessage],
    [h2.Http2ServerRequest, streams.Readable], [h2.Http2ServerResponse, streams.Stream],
  ]) {
    assert.equal(Object.getPrototypeOf(Type), Parent)
    assert.equal(Object.getPrototypeOf(Type.prototype), Parent.prototype)
    assert.equal(Type.usingDomains, events.usingDomains)
    for (const key of ['kMaxEventTargetListeners', 'kMaxEventTargetListenersWarned']) {
      assert.equal(typeof Type[key], 'symbol')
      assert.equal(Type[key], events[key])
    }
  }
  for (const Type of [http.CloseEvent, http.MessageEvent]) {
    assert.equal(Object.getPrototypeOf(Type), Event)
    assert.equal(Type.prototype[Symbol.toStringTag], Type.name)
    assert.deepEqual([Type.NONE, Type.CAPTURING_PHASE, Type.AT_TARGET, Type.BUBBLING_PHASE], [0, 1, 2, 3])
  }
  const Socket = http.WebSocket
  assert.equal(Object.getPrototypeOf(Socket), EventTarget)
  assert.equal(Socket.prototype[Symbol.toStringTag], 'WebSocket')
  assert.equal(Socket[Symbol.for('nodejs.event_target')], true)
  const hybrid = Symbol.for('nodejs.internal.kHybridDispatch')
  assert.equal(typeof Socket.prototype[hybrid], 'function')
  assert.equal(Socket.prototype[hybrid], EventTarget.prototype[hybrid])
  for (const receiver of [Socket, Socket.prototype]) {
    assert.deepEqual([receiver.CONNECTING, receiver.OPEN, receiver.CLOSING, receiver.CLOSED], [0, 1, 2, 3])
  }
  // 公开列表的顺序与报文解析器内部的方法编号不同，QUERY 必须能实际解析和响应。
  const server = http.createServer()
  const [peer, input] = streams.duplexPair()
  try {
    const request = events.once(server, 'request')
    const result = events.once(peer, 'data')
    server.emit('connection', input)
    peer.write('QUERY /query HTTP/1.1\r\nHost: local.test\r\nConnection: close\r\n\r\n')
    const [message, response] = await request
    assert.equal(message.method, 'QUERY')
    response.writeHead(204)
    response.end()
    assert.ok((await result)[0].toString().startsWith('HTTP/1.1 204 ' + http.STATUS_CODES[204]))
  } finally {
    peer.destroy()
    input.destroy()
  }
  return 'ok'
}

function evidence(target, name, type, keys) {
  for (const key of keys.split(' ')) target[name + '.' + key] = type
}

function emitter(target, name) {
  target[name] = 'constructor'
  evidence(target, name, 'constructor', 'EventEmitterAsyncResource')
  evidence(target, name, 'event', 'addAbortListener once on errorMonitor')
  evidence(target, name, 'call', 'getEventListeners getMaxListeners setMaxListeners listenerCount init')
  evidence(target, name + '.prototype', 'event', 'emit on addListener prependListener prependOnceListener once')
  evidence(target, name + '.prototype', 'call', 'setMaxListeners getMaxListeners removeListener off removeAllListeners listeners rawListeners listenerCount eventNames')
}

function review(name, verificationTypes, run, ...helpers) {
  const id = 'behavior/http-review-' + name
  const apis = Object.keys(verificationTypes)
  const args = ['require', ...helpers.map(helper => helper.toString())]
  return {
    id, filename: id + '.cjs', category: 'behavior', modules: [...new Set(apis.map(path => path.split('.')[0]))],
    apis, verifiedApis: apis, verificationTypes,
    source: 'return await (' + run.toString() + ')(' + args.join(',') + ')',
  }
}

export function httpReviewCases() {
  const events = {}
  for (const module of ['node:http', 'node:https']) {
    emitter(events, module + '.Agent')
    emitter(events, module + '.Server')
    evidence(events, module + '.Agent.prototype', 'call', 'getName destroy')
    evidence(events, module + '.Server.prototype', 'call', 'address setTimeout getConnections closeIdleConnections closeAllConnections')
    evidence(events, module + '.Server.prototype', 'getter', 'listening')
  }
  for (const type of ['IncomingMessage', 'OutgoingMessage', 'ServerResponse']) emitter(events, 'node:http.' + type)
  const plain = {}
  const framed = {}
  emitter(plain, 'node:http.ClientRequest')
  emitter(framed, 'node:http2.Http2ServerRequest')
  emitter(framed, 'node:http2.Http2ServerResponse')
  for (const name of ['node:http.ClientRequest', 'node:http.OutgoingMessage', 'node:http.ServerResponse', 'node:http2.Http2ServerResponse']) {
    const target = name.startsWith('node:http2.') ? framed : plain
    const proto = name + '.prototype'
    evidence(target, proto, 'getter', 'socket connection headersSent writableEnded writableFinished writableObjectMode writableHighWaterMark writableCorked writableLength writableNeedDrain')
    evidence(target, proto, 'call', 'setHeader appendHeader getHeader getHeaderNames getHeaders hasHeader removeHeader cork uncork')
    if (target === plain) {
      evidence(target, proto, 'getter', 'closed errored')
      evidence(target, proto, 'call', 'setHeaders getRawHeaderNames')
    }
  }
  evidence(plain, 'node:http', 'call', 'isValidHeaderName isValidHeaderValue createServer')
  evidence(plain, 'node:http.OutgoingMessage.prototype', 'call', 'addTrailers')
  evidence(plain, 'node:http.ClientRequest.prototype', 'call', 'destroy')
  evidence(plain, 'node:http.ClientRequest.prototype', 'getter', 'path')
  evidence(plain, 'node:http.ServerResponse.prototype', 'call', 'assignSocket detachSocket writeHead write end')
  evidence(plain, 'node:http.ServerResponse.prototype', 'value', 'statusCode statusMessage')
  evidence(plain, 'node:http.IncomingMessage.prototype', 'getter', 'headers headersDistinct trailers trailersDistinct connection signal')
  plain['node:http.IncomingMessage.prototype[Symbol.asyncIterator]'] = 'call'
  evidence(framed, 'node:http2', 'call', 'getDefaultSettings getPackedSettings getUnpackedSettings connect performServerHandshake')
  evidence(framed, 'node:http2.Http2ServerRequest.prototype', 'getter', 'stream headers rawHeaders method url scheme authority httpVersion httpVersionMajor httpVersionMinor socket connection aborted complete trailers rawTrailers')
  evidence(framed, 'node:http2.Http2ServerResponse.prototype', 'getter', 'stream sendDate statusCode finished')
  evidence(framed, 'node:http2.Http2ServerResponse.prototype', 'call', 'setTrailer addTrailers writeHead write end')
  const inherited = {}
  const streams = {}
  const readers = {}
  const roots = ['node:http.IncomingMessage', 'node:http2.Http2ServerRequest']
  const streamClasses = [...roots, 'node:http.OutgoingMessage', 'node:http.ClientRequest', 'node:http.ServerResponse', 'node:http2.Http2ServerResponse']
  const values = {
    'node:http.METHODS': 'value',
    'node:http.STATUS_CODES': 'value',
    'node:https.globalAgent': 'value',
    'node:http2.constants': 'value',
    'node:http2.sensitiveHeaders': 'value',
    'node:http.WebSocket[Symbol.for("nodejs.event_target")]': 'value',
    'node:http.WebSocket.prototype[Symbol.for("nodejs.internal.kHybridDispatch")]': 'value',
  }
  for (const type of ['node:http.CloseEvent', 'node:http.MessageEvent']) {
    evidence(values, type, 'value', 'NONE CAPTURING_PHASE AT_TARGET BUBBLING_PHASE')
  }
  for (const type of ['node:http.CloseEvent', 'node:http.MessageEvent', 'node:http.WebSocket']) {
    values[type + '.prototype[Symbol.toStringTag]'] = 'value'
  }
  for (const type of ['node:http.WebSocket', 'node:http.WebSocket.prototype']) {
    evidence(values, type, 'value', 'CONNECTING OPEN CLOSING CLOSED')
  }
  values['node:http.Agent.defaultMaxSockets'] = 'value'
  values['node:https.Agent.defaultMaxSockets'] = 'value'
  for (const type of [...streamClasses, 'node:http.Agent', 'node:https.Agent', 'node:http.Server', 'node:https.Server']) {
    evidence(inherited, type, 'constructor', 'EventEmitter')
    evidence(inherited, type, 'event', 'captureRejectionSymbol')
    evidence(inherited, type, 'setter', 'defaultMaxListeners captureRejections')
    evidence(values, type, 'value', 'usingDomains kMaxEventTargetListeners kMaxEventTargetListenersWarned')
  }
  for (const type of streamClasses) {
    evidence(streams, type, 'constructor', 'Stream Readable Writable Duplex Transform PassThrough')
    evidence(streams, type, 'getter', 'promises')
    evidence(streams, type, 'call', 'isDestroyed isReadable isWritable isDisturbed isErrored destroy setDefaultHighWaterMark getDefaultHighWaterMark')
    evidence(streams, type, 'call', 'duplexPair pipeline compose finished addAbortSignal')
  }
  for (const type of roots) {
    evidence(readers, type, 'constructor', 'ReadableState')
    evidence(readers, type, 'call', 'from fromWeb toWeb wrap')
  }
  const readCases = roots.map((type, index) => {
    const target = {}
    const name = type + '.prototype'
    evidence(target, name, 'call', 'toArray map filter flatMap drop take every some find reduce forEach iterator')
    evidence(target, name, 'call', 'destroy pause resume pipe unpipe read push unshift setEncoding isPaused wrap')
    evidence(target, name, 'getter', 'readable readableDidRead readableAborted readableObjectMode readableBuffer readableLength readableEncoding readableEnded readableHighWaterMark readableFlowing closed errored destroyed')
    target[name + '[Symbol.asyncIterator]'] = 'call'
    target[name + '[Symbol.asyncDispose]'] = 'call'
    target[name + '[Symbol.for("nodejs.rejection")]'] = 'call'
    target[name + '[Symbol.for("Stream.toAsyncStreamable")]'] = 'error'
    return review(index ? 'read-frames' : 'read-messages', target, reads, index === 1)
  })
  const interim = {}
  evidence(interim, 'node:http.ServerResponse.prototype', 'call', 'writeInformation writeContinue writeProcessing writeEarlyHints writeHeader addTrailers')
  const frameHints = {}
  evidence(frameHints, 'node:http2.Http2ServerRequest.prototype', 'call', 'setTimeout')
  evidence(frameHints, 'node:http2.Http2ServerResponse.prototype', 'call', 'setTimeout writeInformation writeContinue writeEarlyHints createPushResponse flushHeaders')
  evidence(frameHints, 'node:http2.Http2ServerResponse.prototype', 'warning', 'statusMessage')
  const web = {}
  for (const type of ['node:http.MessageEvent.prototype', 'node:http.CloseEvent.prototype']) {
    evidence(web, type, 'getter', 'type timeStamp target currentTarget srcElement eventPhase cancelBubble')
    evidence(web, type, 'call', 'initEvent composedPath stopPropagation stopImmediatePropagation')
    web[type + '[Symbol.for("nodejs.util.inspect.custom")]'] = 'call'
  }
  const config = {}
  evidence(config, 'node:http', 'getter', 'globalAgent maxHeaderSize')
  evidence(config, 'node:http', 'call', 'setMaxIdleHTTPParsers setGlobalProxyFromEnv')
  evidence(config, 'node:https', 'call', 'createServer')
  evidence(config, 'node:https.Server.prototype', 'call', 'getTicketKeys setTicketKeys setSecureContext addContext')
  const cancel = {}
  const servers = [false, true].map(secure => {
    const type = secure ? 'node:https.Server.prototype' : 'node:http.Server.prototype'
    const server = {
      [type + '[Symbol.asyncDispose]']: 'call',
      [type + '[Symbol.for("nodejs.rejection")]']: 'call',
    }
    evidence(server, type, 'call', 'listen ref unref close address')
    evidence(server, type, 'getter', 'listening')
    return {
      ...review(secure ? 'secure-listener' : 'listener', server, listen, secure),
      mode: secure ? 'https-listener-loopback' : 'loopback',
    }
  })
  const agents = {}
  const releases = { 'node:http.ServerResponse.prototype.destroy': 'call' }
  for (const name of ['OutgoingMessage', 'ServerResponse', 'ClientRequest']) {
    releases['node:http.' + name + '.prototype[Symbol.for("nodejs.rejection")]'] = 'call'
  }
  const releaseH2 = {}
  evidence(releaseH2, 'node:http2.Http2ServerResponse.prototype', 'call', 'pipe destroy')
  for (const type of ['node:http.Agent', 'node:https.Agent']) {
    evidence(agents, type + '.prototype', 'call', 'createSocket keepSocketAlive reuseSocket removeSocket addRequest')
  }
  evidence(agents, 'node:http.ClientRequest.prototype', 'call', 'onSocket')
  evidence(cancel, 'node:http', 'call', 'get request')
  evidence(cancel, 'node:https', 'call', 'get request')
  evidence(cancel, 'node:http.ClientRequest.prototype', 'call', 'abort destroy setTimeout clearTimeout addTrailers')
  evidence(cancel, 'node:http.ClientRequest.prototype', 'getter', 'closed socket')
  for (const type of ['IncomingMessage', 'ServerResponse', 'OutgoingMessage']) {
    evidence(cancel, 'node:http.' + type + '.prototype', 'call', 'setTimeout')
  }
  return [
    review('messages', events, messages, listeners),
    review('headers', plain, httpMessages, listeners, fields),
    review('frames', framed, framedMessages, listeners, fields),
    review('event-defaults', inherited, defaults),
    review('stream-tools', streams, streamTools),
    review('read-tools', readers, readTools),
    ...readCases,
    review('information', interim, information),
    review('frame-information', frameHints, frameInformation),
    review('web-events', web, webEvents),
    review('agent-sockets', agents, agentSockets),
    review('public-data', values, publicData, JSON.stringify({
      methods: METHODS, status: STATUS_CODES,
      enumerable: Object.keys(http2Constants).length, all: Object.getOwnPropertyNames(http2Constants).length,
    })),
    review('release-messages', releases, releaseMessages),
    review('release-frames', releaseH2, releaseFrames),
    ...servers,
    {
      ...review('configuration', config, configuration),
      verifiedBranches: Object.fromEntries(Object.keys(config).filter(id => id.startsWith('node:https.Server.'))
        .map(id => [id, 'before-listen'])),
    },
    {
      ...review('cancel-before-connect', cancel, cancellation),
      verifiedBranches: Object.fromEntries(['node:http.get', 'node:http.request', 'node:https.get', 'node:https.request']
        .map(id => [id, 'cancel-before-connect'])),
    },
  ]
}
