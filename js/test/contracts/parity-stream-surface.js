const assert = require('node:assert/strict')
const http = require('node:http')
const http2 = require('node:http2')
const https = require('node:https')
const { Readable, Duplex, Transform, PassThrough } = require('node:stream')

// 模块的 ESM 默认导出与 CommonJS 一致，不应从类的 default 属性取得未校验的旧构造器。
assert.equal((await import('node:stream')).default, require('node:stream'))
assert.equal((await import('node:_stream_readable')).default, Readable)
assert.equal(require('node:_stream_readable'), Readable)
for (const Type of [Readable, Duplex, Transform, PassThrough]) {
  const Imported = Type.default ?? Type
  assert.equal(Imported, Type)
  assert.throws(() => new Imported({ defaultEncoding: '' }), { code: 'ERR_UNKNOWN_ENCODING' })
}

// HTTP 输入沿用当前会话的实际 Readable。继承的方法应在同一条管道中交付数据。
for (const Type of [http.IncomingMessage, http2.Http2ServerRequest]) {
  assert.equal(Object.getPrototypeOf(Type), Readable)
  assert.equal(Object.getPrototypeOf(Type.prototype), Readable.prototype)
  assert.equal(Type.finished, Readable.finished)
}
for (const Type of [Readable, Duplex, Transform, PassThrough, http.IncomingMessage, http2.Http2ServerRequest]) {
  assert.equal('default' in Type, false)
  assert.equal('asIndexedPairs' in Type.prototype, false)
  assert.equal(typeof Type.prototype[Symbol.asyncIterator], 'function')
  const names = []
  for (const name in Type.prototype) names.push(name)
  assert.ok(names.includes('compose'))
}
const source = Readable.from([1, 2, 3])
const composed = source.compose(async function* (input) {
  for await (const item of input) yield item + 1
})
assert.deepEqual(await composed.toArray(), [2, 3, 4])
const read = Object.getOwnPropertyDescriptor(http2.Http2ServerRequest.prototype, 'read')
assert.equal(read.enumerable, false)
assert.equal(read.value.length, 1)

// Web 流的完成观察不锁定流，控制器暴露的错误与等待结果必须是同一个对象。
for (const Type of [ReadableStream, WritableStream]) {
  const stream = new Type()
  const closed = Symbol.for('nodejs.webstream.isClosedPromise')
  const fail = Symbol.for('nodejs.webstream.controllerErrorFunction')
  const errored = Symbol.for('nodejs.stream.errored')
  const active = Symbol.for(Type === ReadableStream ? 'nodejs.stream.readable' : 'nodejs.stream.writable')
  for (const symbol of [closed, fail, errored, active]) {
    const descriptor = Object.getOwnPropertyDescriptor(Type.prototype, symbol)
    assert.equal(descriptor.configurable, true)
    assert.equal(descriptor.enumerable, false)
    if (symbol === fail) assert.equal(descriptor.writable, true)
  }
  assert.equal(stream[active], true)
  assert.equal(stream[errored], false)
  const completion = stream[closed]
  assert.equal(completion, stream[closed])
  assert.equal(Object.hasOwn(stream, closed), false)
  assert.equal(stream.locked, false)
  const failure = new Error('cancelled')
  const waiting = assert.rejects(completion.promise, error => error === failure)
  stream[fail](failure)
  await waiting
  assert.equal(stream[errored], true)
  assert.equal(stream[active], false)
}

// 带栈入口和无栈入口使用相同的字段校验规则。宽松模式仍拒绝换行和空字符。
assert.equal(http.validateHeaderName.length, 0)
assert.equal(http.validateHeaderValue.length, 0)
assert.equal(http.validateHeaderName.withoutStackTrace.length, 2)
assert.equal(http.validateHeaderValue.withoutStackTrace.length, 3)
assert.throws(() => http.validateHeaderName.withoutStackTrace('bad name'), error =>
  error.code === 'ERR_INVALID_HTTP_TOKEN' && error.stack === String(error))
assert.throws(() => http.validateHeaderValue('x', '\x01'), { code: 'ERR_INVALID_CHAR' })
http.validateHeaderValue.withoutStackTrace('x', '\x01', true)
for (const value of ['\n', '\r', '\0']) {
  assert.throws(() => http.validateHeaderValue('x', value, true), { code: 'ERR_INVALID_CHAR' })
}

// 事件构造时保存字典值。端口列表是冻结的快照，data 仍指向原来的对象。
const original = { id: 1 }
const options = { data: original, origin: 42, ports: [], cancelable: true }
const message = new http.MessageEvent('message', options)
options.data = null
options.ports.push(null)
assert.equal(message.data, original)
assert.equal(message.origin, '42')
assert.deepEqual(message.ports, [])
assert.ok(Object.isFrozen(message.ports))
message.returnValue = false
assert.equal(message.defaultPrevented, true)
assert.equal(message.isTrusted, false)
const close = new http.CloseEvent('close', { code: 65537, reason: 7 })
assert.equal(close.code, 1)
assert.equal(close.reason, '7')
assert.throws(() => new http.MessageEvent('message', { ports: [1] }), TypeError)
for (const [Type, key] of [[http.WebSocket, 'send'], [http.MessageEvent, 'data'], [http.CloseEvent, 'reason']]) {
  assert.ok(Object.getOwnPropertyDescriptor(Type.prototype, key).enumerable)
}

// TLS 连接池区分选项的类型、顺序和身份。只查询分组名称，不建立网络连接。
const agent = new https.Agent()
const target = {
  host: 'local', port: 444, servername: 'else', ciphers: 'default', ALPNProtocols: ['h2', 'http/1.1'],
  maxVersion: 'TLSv1.3', ca: Buffer.from('sample'),
}
assert.equal(agent.getName(target), 'local:444::v6:c2FtcGxl:::default::::else::TLSv1.3:::::::::::::a2:5:s2:h2:11:s8:http/1.1:::::')
assert.notEqual(agent.getName({ ca: ['abc', 'd'] }), agent.getName({ ca: ['a', 'bcd'] }))
assert.notEqual(agent.getName({ ca: Buffer.from('x') }), agent.getName({ ca: 'x' }))
const context = {}
assert.equal(agent.getName({ secureContext: context }), agent.getName({ secureContext: context }))
assert.notEqual(agent.getName({ secureContext: context }), agent.getName({ secureContext: {} }))
agent.destroy()
'ok'
