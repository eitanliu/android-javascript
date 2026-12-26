const assert = require('node:assert/strict')
const http = require('node:http')
const https = require('node:https')
const { Stream, Readable, Writable, PassThrough } = require('node:stream')
const { EventEmitter, once } = require('node:events')

// 输出消息是可写的 HTTP 流，不能把它当成通用 Writable 创建或读取。
for (const [Type, Base] of [
  [http.Agent, EventEmitter],
  [https.Agent, http.Agent],
  [http.OutgoingMessage, Stream],
  [http.ClientRequest, http.OutgoingMessage],
  [http.ServerResponse, http.OutgoingMessage],
]) {
  assert.equal(Object.getPrototypeOf(Type), Base)
  assert.equal(Object.getPrototypeOf(Type.prototype), Base.prototype)
}
assert.equal(Object.getPrototypeOf(http.IncomingMessage.prototype), Readable.prototype)
assert.equal(new http.Agent().getName(), 'localhost::')
const outgoing = new http.OutgoingMessage()
assert.equal(outgoing instanceof Writable, false)
assert.equal(outgoing.writable, true)
assert.equal(outgoing.writableLength, 0)
assert.equal(outgoing.writableEnded, false)
assert.equal(outgoing.writableNeedDrain, false)
outgoing.cork()
assert.equal(outgoing.writableCorked, 1)
outgoing.uncork()
assert.equal(outgoing.writableCorked, 0)
assert.throws(() => outgoing.pipe(), { code: 'ERR_STREAM_CANNOT_PIPE' })
const errors = []
outgoing.once('error', error => errors.push(error.code))
assert.equal(outgoing.pipe(new PassThrough()), undefined)
assert.deepEqual(errors, ['ERR_STREAM_CANNOT_PIPE'])
assert.throws(() => outgoing.write('x'), { code: 'ERR_METHOD_NOT_IMPLEMENTED' })
assert.throws(() => outgoing.setHeaders({}), { code: 'ERR_INVALID_ARG_TYPE' })
const cookies = ['a=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT', 'b=2; Secure']
const headers = new Headers(cookies.map(value => ['Set-Cookie', value]))
assert.equal(outgoing.setHeaders(headers), outgoing)
assert.deepEqual(outgoing.getHeader('set-cookie'), cookies)
assert.equal(outgoing.setHeaders(new Map([['set-cookie', 'c=3']])), outgoing)
assert.deepEqual(outgoing.getHeader('Set-Cookie'), ['c=3'])
assert.equal(outgoing.setHeaders({
  keys() { return ['X-Test'] },
  get() { return 'custom' },
  *[Symbol.iterator]() { yield ['X-Test', 'custom'] },
}), outgoing)
assert.equal(outgoing.getHeader('x-test'), 'custom')
assert.equal(outgoing.destroy(), outgoing)
assert.equal(outgoing.destroyed, true)

// 尚未收完的输入被销毁时触发 aborted，保留可读流的关闭顺序。
const input = new http.IncomingMessage(null)
assert.equal(input.httpVersion, null)
assert.equal(input.statusCode, null)
assert.equal(input.statusMessage, null)
input.headersDistinct = { x: ['1', '2'] }
assert.deepEqual(input.headersDistinct.x, ['1', '2'])
input.trailers = { y: 'done' }
assert.equal(input.trailers.y, 'done')
const signal = input.signal
const aborted = []
input.on('aborted', () => aborted.push(input.aborted))
const closed = once(input, 'close')
input.destroy()
await closed
assert.deepEqual(aborted, [true])
assert.ok(signal.aborted)

// 用内存双工流承接真实 HTTP 字节，无需监听端口或访问远程服务。
const socket = new PassThrough()
const response = new http.ServerResponse({ method: 'GET', httpVersionMajor: 1, httpVersionMinor: 1 })
const parts = []
socket.on('data', data => parts.push(data))
const assigned = once(response, 'socket')
response.assignSocket(socket)
assert.equal((await assigned)[0], socket)
assert.equal(response.connection, socket)
assert.equal(response.writableHighWaterMark, socket.writableHighWaterMark)
response.setHeader('Content-Length', 4)
const repeated = ['one']
response.setHeader('X-Repeat', repeated)
assert.equal(response.appendHeader('x-repeat', ['two', 'three']), response)
assert.equal(response.getHeader('X-Repeat'), repeated)
assert.deepEqual(repeated, ['one', 'two', 'three'])
assert.ok(response.getRawHeaderNames().includes('X-Repeat'))
assert.throws(() => response.appendHeader('X-Repeat', 'bad\nvalue'), { code: 'ERR_INVALID_CHAR' })
assert.equal(repeated.length, 3)
response.writeHead(200)
assert.throws(() => response.appendHeader('X', 'Y'), { code: 'ERR_HTTP_HEADERS_SENT' })
const finish = once(response, 'finish')
assert.equal(response.write, http.OutgoingMessage.prototype.write)
assert.equal(http.OutgoingMessage.prototype.write.call(response, 'a'), true)
assert.equal(response.write('b'), true)
assert.equal(response.end('cd'), response)
assert.equal(response.writableEnded, true)
await finish
assert.equal(response.writableFinished, true)
const wire = Buffer.concat(parts).toString()
assert.match(wire, /^HTTP\/1\.1 200 OK\r\n/)
assert.ok(wire.endsWith('\r\n\r\nabcd'))
socket.destroy()
'ok'
