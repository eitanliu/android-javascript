const assert = require('node:assert/strict')
const { Duplex, Readable, Stream } = require('node:stream')
const { once } = require('node:events')
const { Http2ServerRequest, Http2ServerResponse } = require('node:http2')

// 用公开的双工流接口控制读写和协议事件，不创建连接或访问实现私有字段。
function transport() {
  const stream = new Duplex({
    autoDestroy: false,
    emitClose: false,
    read() {},
    write(chunk, encoding, done) {
      this.body.push(chunk)
      done()
    },
  })
  stream.body = []
  stream.headersSent = false
  stream.info = []
  stream.setTimeout = (ms, callback) => {
    stream.timeout = ms
    if (callback) stream.once('timeout', callback)
  }
  stream.respond = (headers, options) => {
    stream.headersSent = true
    stream.sent = { headers: { ...headers }, options: { ...options } }
  }
  stream.additionalHeaders = headers => stream.info.push({ ...headers })
  stream.sendTrailers = trailers => { stream.sentTrailers = { ...trailers } }
  return stream
}

const input = transport()
const fields = { ':method': 'POST', ':authority': 'example.test', ':scheme': 'https', ':path': '/request' }
const raw = [':method', 'POST']
const request = new Http2ServerRequest(input, fields, {}, raw)
assert.ok(request instanceof Readable)
assert.equal(request.headers, fields)
assert.equal(request.rawHeaders, raw)
assert.equal(request.stream, input)
assert.equal(request.httpVersion, '2.0')
assert.equal(request.method, 'POST')
assert.equal(request.authority, 'example.test')
assert.equal(request.scheme, 'https')
assert.equal(request.url, '/request')
assert.throws(() => { request.method = '' }, { code: 'ERR_INVALID_ARG_VALUE' })
request.url = '/updated'
assert.equal(fields[':path'], '/updated')
const paired = new Http2ServerResponse(input)
assert.equal(paired.req, request)
assert.equal(paired.socket, request.socket)
let timedOut = 0
assert.equal(request.setTimeout(25, () => timedOut++), request)
assert.equal(input.timeout, 25)
input.emit('timeout')
assert.equal(timedOut, 1)
const chunks = []
request.on('data', data => chunks.push(data))
const ended = once(request, 'end')
input.push('first')
input.push('第二')
input.emit('trailers', { checksum: 'hash' }, 0, ['checksum', 'hash'])
input.push(null)
await ended
assert.equal(Buffer.concat(chunks).toString(), 'first第二')
assert.equal(request.complete, true)
assert.equal(request.aborted, false)
assert.equal(request.trailers.checksum, 'hash')
assert.deepEqual(request.rawTrailers, ['checksum', 'hash'])
const cancelled = transport()
const interrupted = new Http2ServerRequest(cancelled, { host: 'example.test' })
let aborted = 0
interrupted.on('aborted', () => aborted++)
cancelled.emit('aborted')
assert.equal(interrupted.authority, 'example.test')
assert.equal(interrupted.aborted, true)
assert.equal(interrupted.complete, true)
assert.equal(aborted, 1)

// 响应独立验证写入、尾部字段、完成与关闭。底层流关闭时才交付 finish 和 close。
const output = transport()
const response = new Http2ServerResponse(output)
assert.ok(response instanceof Stream)
assert.equal(response.stream, output)
assert.equal(response.statusCode, 200)
assert.equal(response.sendDate, true)
const pushed = transport()
output.pushStream = (headers, options, callback) => {
  assert.equal(headers[':path'], '/style.css')
  assert.deepEqual(options, {})
  callback(null, pushed)
}
const push = await new Promise((resolve, reject) => {
  response.createPushResponse({ ':path': '/style.css' }, (error, child) => error ? reject(error) : resolve(child))
})
assert.equal(push.stream, pushed)
push.end()
assert.equal(pushed.sent.options.endStream, true)
assert.throws(() => { response.statusCode = 101 }, { code: 'ERR_HTTP2_INFO_STATUS_NOT_ALLOWED' })
assert.throws(() => { response.statusCode = 600 }, { code: 'ERR_HTTP2_STATUS_INVALID' })
assert.throws(() => response.setHeader(':status', 200), { code: 'ERR_HTTP2_PSEUDOHEADER_NOT_ALLOWED' })
assert.throws(() => response.setHeader('x-value', null), { code: 'ERR_HTTP2_INVALID_HEADER_VALUE' })
response.sendDate = false
response.setHeader('X-List', 'a')
response.appendHeader('x-list', ['b', 'c'])
assert.deepEqual(response.getHeader('X-LIST'), ['a', 'b', 'c'])
assert.equal(Object.getPrototypeOf(response.getHeaders()), null)
assert.equal(response.writeContinue(), true)
assert.equal(response.writeEarlyHints({ link: '</a>; rel=preload' }), true)
assert.deepEqual(output.info, [{ ':status': 100 }, { Link: '</a>; rel=preload', ':status': 103 }])
assert.equal(response.writeHead(201, { 'X-Test': 'yes' }), response)
assert.equal(response.headersSent, true)
assert.equal(response.writeContinue(), false)
assert.throws(() => response.removeHeader('x-test'), { code: 'ERR_HTTP2_HEADERS_SENT' })
assert.deepEqual(output.sent, {
  headers: { 'x-list': ['a', 'b', 'c'], 'x-test': 'yes', ':status': 201 },
  options: { endStream: false, waitForTrailers: true, sendDate: false },
})
const events = []
response.on('finish', () => events.push('finish'))
response.on('close', () => events.push('close'))
response.addTrailers({ Checksum: 'done' })
assert.equal(response.write('prefix-'), true)
await new Promise(resolve => response.end('end', resolve))
assert.equal(Buffer.concat(output.body).toString(), 'prefix-end')
assert.equal(response.writableEnded, true)
output.emit('wantTrailers')
assert.deepEqual(output.sentTrailers, { checksum: 'done' })
output.emit('close')
output.emit('close')
assert.deepEqual(events, ['finish', 'close'])
assert.equal(response.socket, undefined)
'ok'
