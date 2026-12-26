const assert = require('node:assert/strict')
const http = require('node:http')
assert.equal(http.WebSocket, globalThis.WebSocket)
assert.equal(http.WebSocket.CONNECTING, 0)
assert.equal(http.WebSocket.CLOSED, 3)
assert.throws(() => new http.WebSocket('ws://localhost/#invalid'), { name: 'SyntaxError' })
assert.throws(() => new http.WebSocket('ws://localhost/', ['a', 'a']), { name: 'SyntaxError' })

// 所有构造均在协议或地址校验阶段失败，不启动网络连接。
const { WebSocket } = http
const invalidURL = 'ws://127.0.0.1/#invalid'
assert.throws(() => new WebSocket(), {
  name: 'TypeError', message: 'WebSocket constructor: 1 argument required, but 0 found.',
})
function syntaxError(message) {
  return error => error instanceof DOMException && error.name === 'SyntaxError' &&
    error.code === DOMException.SYNTAX_ERR && error.message === message
}
assert.throws(() => new WebSocket('/relative'), syntaxError('TypeError: Invalid URL'))
assert.throws(() => new WebSocket('file:///'), syntaxError('expected a ws: or wss: url'))
assert.throws(() => new WebSocket('https://127.0.0.1/#'), syntaxError('hash'))
assert.throws(() => new WebSocket(invalidURL, ['duplicate', 'duplicate']), syntaxError('hash'))
for (const protocols of [
  [''], ['has space'], ['not/token'], ['中文'], ['echo', 'ECHO'],
  new Set(['one', 'ONE']), { protocols: ['dup', 'DUP'] },
]) {
  assert.throws(() => new WebSocket('ws://127.0.0.1/', protocols), syntaxError('Invalid Sec-WebSocket-Protocol value'))
}
const order = []
const address = {
  toString() {
    order.push('url')
    return invalidURL
  },
}
const options = {
  get dispatcher() { order.push('dispatcher') },
  get headers() { order.push('headers') },
  get protocols() {
    order.push('protocols')
    return [{
      toString() {
        order.push('item')
        return 'echo'
      },
    }]
  },
}
assert.throws(() => new WebSocket(address, options), syntaxError('hash'))
assert.deepEqual(order, ['dispatcher', 'headers', 'protocols', 'item', 'url'])
assert.throws(() => new WebSocket(invalidURL, [Symbol()]), TypeError)
assert.throws(() => new WebSocket(invalidURL, { headers: true }), TypeError)
assert.throws(() => new WebSocket(Symbol()), TypeError)
const marker = new Error('conversion')
const throwing = { toString() { throw marker } }
assert.throws(() => new WebSocket(address, [throwing]), error => error === marker)
assert.throws(() => new WebSocket(throwing), error => error === marker)
assert.equal(order.length, 5)

// 普通接收者先检查品牌，只有原型链匹配时才转换参数，不能借用任意对象发起操作。
const proto = WebSocket.prototype
const illegal = { name: 'TypeError', code: 'ERR_INVALID_THIS', message: 'Illegal invocation' }
for (const key of [
  'url', 'readyState', 'bufferedAmount', 'protocol', 'extensions', 'binaryType',
  'onopen', 'onmessage', 'onclose', 'onerror',
]) {
  const descriptor = Object.getOwnPropertyDescriptor(proto, key)
  assert.throws(() => descriptor.get.call({}), illegal)
  if (descriptor.set) assert.throws(() => descriptor.set.call({}, null), illegal)
}
assert.throws(() => proto.send.call({}, throwing), illegal)
assert.throws(() => proto.close.call(null, Symbol(), throwing), illegal)
const uninitialized = Object.create(proto)
assert.throws(() => uninitialized.send(), {
  name: 'TypeError', message: 'WebSocket.send: 1 argument required, but 0 found.',
})
assert.throws(() => uninitialized.send(throwing), error => error === marker)
assert.throws(() => uninitialized.close(1001, throwing), error => error === marker)
assert.throws(() => uninitialized.close(1000, 'x'.repeat(124)), TypeError)
const conversions = []
const code = {
  valueOf() {
    conversions.push('code')
    return 1001
  },
}
const reason = {
  toString() {
    conversions.push('reason')
    return 'message'
  },
}
assert.throws(() => uninitialized.close(code, reason), TypeError)
assert.deepEqual(conversions, ['code', 'reason'])

const close = new http.CloseEvent('close', { code: 1000, reason: 'done', wasClean: true })
assert.equal(close.code, 1000)
assert.equal(close.wasClean, true)
const message = new http.MessageEvent('message', { data: '你好', origin: 'ws://localhost' })
assert.equal(message.data, '你好')
assert.equal(message.origin, 'ws://localhost')
'ok'
