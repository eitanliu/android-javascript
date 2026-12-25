const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { Writable, Transform } = require('node:stream')
const { once } = require('node:events')

const { Stream } = require('node:stream')
const event = Symbol('stream')
const listeners = { empty: [], missing: undefined, data: [() => {}], [event]: () => {} }
assert.equal(Object.hasOwn(Stream.prototype, 'eventNames'), true)
assert.deepEqual(Stream.prototype.eventNames.call({ _events: listeners }), ['data', event])

// Sign 与 Verify 共用数据写入方法，但彼此不是同一种流。
const { Sign, Verify, Hash, Hmac } = crypto
assert.equal(Sign.prototype.update, Verify.prototype.update)
assert.equal(Sign.prototype._write, Verify.prototype._write)
for (const [Type, other, factory] of [[Sign, Verify, crypto.createSign], [Verify, Sign, crypto.createVerify]]) {
  assert.equal(Object.getPrototypeOf(Type), Writable)
  assert.equal(Object.getPrototypeOf(Type.prototype), Writable.prototype)
  assert.equal(Type.length, 2)
  assert.equal(Type.prototype.update.name, 'update')
  assert.equal(Type.prototype._write.length, 3)
  const stream = factory('sha256', { highWaterMark: 11 })
  assert.ok(stream instanceof Type && stream instanceof Writable)
  assert.equal(stream instanceof other, false)
  assert.equal(stream.constructor, Type)
  assert.equal(stream.writableHighWaterMark, 11)
  assert.equal(stream.update('first'), stream)
  const finished = once(stream, 'finish')
  stream.end('last')
  await finished
  assert.equal(stream.writableFinished, true)
  const direct = Type('sha256')
  assert.equal(direct.constructor, Type)
  direct.destroy()
}

// 只有切换到流 API 时才初始化读写队列，普通工厂与 copy 不触发弃用警告。
const common = Object.getPrototypeOf(Hash.prototype)
assert.equal(common, Object.getPrototypeOf(Hmac.prototype))
assert.equal(Object.getPrototypeOf(common), Transform.prototype)
assert.equal(common.constructor.name, 'LazyTransform')
assert.equal(Hash.prototype.update, Hmac.prototype.update)
assert.equal(Hash.prototype._transform, Hmac.prototype._transform)
const warnings = []
function capture(warning) {
  if (['DEP0179', 'DEP0181'].includes(warning.code)) warnings.push([warning.code, warning.message])
}
process.on('warning', capture)
try {
  const hash = crypto.createHash('sha256', { highWaterMark: 13 })
  const mac = crypto.createHmac('sha256', 'stream-contract', { highWaterMark: 13 })
  assert.equal(typeof mac.copy, 'undefined')
  for (const [value, Type, other] of [[hash, Hash, Hmac], [mac, Hmac, Hash]]) {
    assert.ok(value instanceof Type && value instanceof Transform)
    assert.equal(value instanceof other, false)
    assert.equal(value.constructor, Object.getPrototypeOf(Type))
    assert.equal(value.constructor.name, Type === Hash ? 'Hash' : 'Hmac')
    assert.equal(Object.hasOwn(value, '_readableState'), false)
    assert.equal(Object.hasOwn(value, '_writableState'), false)
    assert.equal(value.writableHighWaterMark, 13)
    assert.equal(value.readableHighWaterMark, 13)
    const output = []
    value.on('data', chunk => output.push(chunk))
    const ended = once(value, 'end')
    value.end('stream')
    await ended
    assert.equal(output.length, 1)
    const reference = Type === Hash ? crypto.createHash('sha256').copy() : crypto.createHmac('sha256', 'stream-contract')
    assert.deepEqual(output[0], reference.update('stream').digest())
  }
  assert.deepEqual(warnings, [])
  for (let i = 0; i < 2; i++) {
    assert.ok(new Hash('sha256') instanceof Hash)
    assert.ok(Hmac('sha256', 'stream-contract') instanceof Hmac)
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(warnings, [
    ['DEP0179', 'crypto.Hash constructor is deprecated.'],
    ['DEP0181', 'crypto.Hmac constructor is deprecated.'],
  ])
} finally {
  process.off('warning', capture)
}
'ok'
