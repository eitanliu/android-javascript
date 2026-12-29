const assert = require('node:assert/strict')
const http = require('node:http')
const https = require('node:https')
const { Stream, Readable, Writable, PassThrough } = require('node:stream')
const { EventEmitter, once, errorMonitor } = require('node:events')

// HTTPS 只导出自己的入口。请求和响应沿用 HTTP 类型，默认代理和端口则按协议区分。
const secureExports = ['Agent', 'globalAgent', 'Server', 'createServer', 'get', 'request']
assert.deepEqual(Object.getOwnPropertyNames(https), secureExports)
assert.equal(require('https'), https)
const secureNamespace = await import('node:https')
assert.equal(secureNamespace.default, https)
assert.deepEqual(Object.keys(secureNamespace), [...secureExports, 'default'].sort())
for (const key of secureExports) assert.equal(secureNamespace[key], https[key])
assert.equal(https.request.length, 0)
assert.equal(http.request.length, 3)
assert.equal(http.ClientRequest.length, 3)
for (const [api, protocol, port] of [[http, 'http:', 80], [https, 'https:', 443]]) {
  const original = api.globalAgent
  assert.ok(original instanceof api.Agent)
  assert.equal(original.defaultPort, port)
  assert.equal(original.protocol, protocol)
  assert.equal(original.keepAlive, true)
  assert.equal(api.createServer.name, 'createServer')
  assert.equal(api.createServer.length, 2)
  assert.equal(api.get.length, 3)
  const agent = new api.Agent()
  try {
    api.globalAgent = agent
    for (const method of ['request', 'get']) {
      let connect
      let options
      agent.createConnection = (settings, callback) => {
        connect = callback
        options = settings
      }
      assert.equal(api[method].name, method)
      const request = api[method]({ host: 'unit.invalid', path: '/local' })
      assert.equal(Object.getPrototypeOf(request), http.ClientRequest.prototype)
      assert.equal(request.constructor, http.ClientRequest)
      assert.ok(request instanceof http.OutgoingMessage)
      assert.equal(request.agent, agent)
      assert.equal(request.protocol, protocol)
      assert.equal(request.writableEnded, method === 'get')
      assert.equal(options.host, 'unit.invalid')
      assert.equal(options.port, port)
      const stopped = new Error('test connection stopped')
      const failure = once(request, 'error')
      connect(stopped)
      assert.equal((await failure)[0], stopped)
      request.destroy()
    }
  } finally {
    api.globalAgent = original
    agent.destroy()
  }
}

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
// 输出消息的 pipe 只向接收者同步派发错误。即使目标可以写，也不读取或修改目标流。
const destination = new PassThrough()
const pipe = http.OutgoingMessage.prototype.pipe
const own = Object.getOwnPropertyDescriptor(http.OutgoingMessage.prototype, 'pipe')
assert.ok(own.enumerable && own.writable && own.configurable)
assert.equal(own.value.length, 0)
function checkPipe(message) {
  assert.equal(message.pipe, pipe)
  assert.equal(Object.hasOwn(message, 'pipe'), false)
  assert.throws(() => message.pipe(destination), {
    code: 'ERR_STREAM_CANNOT_PIPE', name: 'Error', message: 'Cannot pipe, not readable',
  })
  const events = []
  message.once(errorMonitor, error => events.push(error))
  message.once('error', function (error) {
    assert.equal(this, message)
    events.push(error)
  })
  assert.equal(message.pipe(destination), undefined)
  assert.equal(events.length, 2)
  assert.equal(events[0], events[1])
  const error = events[0]
  assert.equal(error.constructor, Error)
  assert.equal(String(error), 'Error [ERR_STREAM_CANNOT_PIPE]: Cannot pipe, not readable')
  assert.equal(error.stack.split('\n')[0], String(error))
  assert.equal(message.destroyed, false)
  assert.equal(message.headersSent, false)
  assert.equal(destination.writableLength, 0)
  assert.equal(destination.writableEnded, false)
}
checkPipe(outgoing)
const receiver = new EventEmitter()
let delivered
receiver.once('error', error => { delivered = error })
assert.equal(pipe.call(receiver), undefined)
assert.equal(delivered.code, 'ERR_STREAM_CANNOT_PIPE')
assert.throws(() => pipe.call({}), TypeError)
for (const op of ['write', 'end', 'flushHeaders']) {
  assert.throws(() => outgoing[op]('x'), {
    code: 'ERR_METHOD_NOT_IMPLEMENTED', message: 'The _implicitHeader() method is not implemented',
  })
}
assert.throws(() => outgoing.write(null), { code: 'ERR_STREAM_NULL_VALUES' })
assert.throws(() => outgoing.write(1), { code: 'ERR_INVALID_ARG_TYPE' })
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
checkPipe(response)
assert.throws(() => response.write(new Uint16Array(1)), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => response.end({}), { code: 'ERR_INVALID_ARG_TYPE' })
assert.equal(response.headersSent, false)
assert.equal(response.writableEnded, false)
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
assert.equal(response.flushHeaders(), undefined)
assert.equal(http.OutgoingMessage.prototype.flushHeaders.call(response), undefined)
assert.throws(() => response.appendHeader('X', 'Y'), { code: 'ERR_HTTP_HEADERS_SENT' })
const finish = once(response, 'finish')
assert.equal(response.write, http.OutgoingMessage.prototype.write)
assert.equal(http.OutgoingMessage.prototype.write.call(response, 'a'), true)
assert.equal(response.write('b'), true)
assert.equal(http.OutgoingMessage.prototype.end.call(response, Uint8Array.of(99, 100)), response)
assert.equal(response.writableEnded, true)
await finish
assert.equal(response.writableFinished, true)
const wire = Buffer.concat(parts).toString()
assert.match(wire, /^HTTP\/1\.1 200 OK\r\n/)
assert.equal(wire.match(/HTTP\/1\.1/g).length, 1)
assert.ok(wire.endsWith('\r\n\r\nabcd'))
socket.destroy()

// 建连回调由本例控制。请求在套接字交付前可提交报头和正文，但不能提前发出 finish。
const cancelled = new Error('connection cancelled')
let connect
const client = new http.ClientRequest({
  host: 'unit.invalid', method: 'POST',
  createConnection(options, callback) { connect = callback },
})
checkPipe(client)
const rejects = once(client, 'error')
assert.equal(client.flushHeaders(), undefined)
assert.equal(client.headersSent, true)
assert.equal(client.write('first'), true)
assert.equal(client.end('last'), client)
assert.equal(client.writableEnded, true)
assert.equal(client.writableFinished, false)
connect(cancelled)
assert.equal((await rejects)[0], cancelled)
client.destroy()
destination.destroy()
'ok'
