const assert = require('node:assert/strict')
const { inspect } = require('node:util')
const { ReadStream } = require('node:tty')
const http = require('node:http')

// 自定义检查属于父类，不能泄漏子类载荷，也不应读取被覆盖的事件属性。
for (const event of [
  new http.MessageEvent('message', { cancelable: true, data: 'private' }),
  new http.CloseEvent('close', { code: 1000, reason: 'private', wasClean: true }),
]) {
  event.preventDefault()
  const { type, defaultPrevented, cancelable, timeStamp } = event
  const name = event.constructor.name
  assert.equal(event[inspect.custom], Event.prototype[inspect.custom])
  Object.defineProperty(event, 'type', { get() { throw Error('shadowed property') } })
  assert.equal(inspect(event, { depth: -1 }), name)
  assert.equal(inspect(event, { depth: 0 }), name + ' [Object]')
  for (const colors of [true, false]) {
    const options = { colors, breakLength: 160, depth: 1 }
    assert.equal(inspect(event, options), name + ' ' + inspect({ type, defaultPrevented, cancelable, timeStamp }, options))
  }
}
assert.throws(() => Event.prototype[inspect.custom].call({}, 1, {}), { code: 'ERR_INVALID_THIS' })
// 使用原型验证显示，不发起网络连接。
const socket = Object.create(http.WebSocket.prototype)
assert.equal(socket[inspect.custom], EventTarget.prototype[inspect.custom])
assert.equal(inspect(socket), 'WebSocket {}')
assert.equal(inspect(socket, { depth: -1 }), 'WebSocket')
assert.equal(AbortSignal.length, 0)
assert.throws(() => new AbortSignal(), { code: 'ERR_ILLEGAL_CONSTRUCTOR' })
const controller = new AbortController()
assert.equal(inspect(controller), 'AbortController { signal: AbortSignal { aborted: false } }')
controller.abort('private reason')
assert.equal(inspect(controller.signal), 'AbortSignal { aborted: true }')

// 直接构造和断言抛出的错误共用检查方法，预览不改变原始值。
const actual = 'a'.repeat(512) + 'tail'
const failure = new assert.AssertionError({
  actual, expected: { nested: true }, message: 'check', operator: '==', diff: 'full',
})
assert.equal(Object.hasOwn(failure, inspect.custom), false)
assert.equal(failure[inspect.custom], assert.AssertionError.prototype[inspect.custom])
assert.match(inspect(failure), /actual: 'tail\.\.\.'/)
assert.match(inspect(failure), /expected: \[Object\]/)
assert.match(inspect(failure), /diff: 'full'/)
assert.equal(failure.actual, actual)
assert.throws(() => assert.strictEqual(1, 2), error =>
  error instanceof assert.AssertionError && error[inspect.custom] === failure[inspect.custom])

// 不创建终端。借用方法时保留调用者对象，并在参数无效时保持原状态。
const reader = Object.create(ReadStream.prototype)
for (const [mode, raw] of [[true, 'raw'], [false, false], ['io', 'io'], [0, false], [1, 'raw'], ['raw', 'raw']]) {
  assert.equal(reader.setRawMode(mode), reader)
  assert.equal(reader.rawMode, raw)
  assert.equal(reader.isRaw, raw !== false)
}
assert.throws(() => reader.setRawMode('normal'), { name: 'TypeError', code: 'ERR_INVALID_ARG_VALUE' })
assert.equal(reader.rawMode, 'raw')
assert.equal(reader._handle, undefined)
'ok'
