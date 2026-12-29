const assert = require('node:assert/strict')
const { isMarkedAsUntransferable, markAsUntransferable, MessageChannel } = require('node:worker_threads')
const first = Buffer.from(Uint8Array.of(9, 0, 7))
const second = Buffer.from('abc')
assert.equal(first.buffer.byteLength, Buffer.poolSize)
assert.equal(first.buffer, second.buffer)
assert.equal(first.byteOffset % 8, 0)
assert.equal(second.byteOffset, first.byteOffset + 8)
assert.equal(Buffer.allocUnsafe(4).buffer, first.buffer)
assert.equal(Buffer.concat([Buffer.of(6)]).buffer, first.buffer)
assert.ok(isMarkedAsUntransferable(first.buffer))
assert.throws(() => structuredClone(first, { transfer: [first.buffer] }), { name: 'DataCloneError' })
if (first.buffer.transfer) assert.throws(() => first.buffer.transfer(), TypeError)
assert.equal(second.toString(), 'abc')
const clone = structuredClone(second)
assert.notEqual(clone.buffer, second.buffer)
assert.deepEqual(Array.from(clone), [97, 98, 99])
const storage = new ArrayBuffer(16)
assert.equal(Buffer.from(storage, 2, 4).buffer, storage)
for (const own of [Buffer.alloc(1), Buffer.of(9), Buffer.allocUnsafeSlow(5), Buffer.allocUnsafe(Buffer.poolSize >>> 1)]) {
  assert.equal(own.buffer.byteLength, own.length)
  assert.equal(isMarkedAsUntransferable(own.buffer), false)
}
markAsUntransferable(storage)
const { port1, port2 } = new MessageChannel()
try {
  assert.ok(isMarkedAsUntransferable(storage))
  assert.throws(() => port1.postMessage(storage, [storage]), { name: 'DataCloneError' })
  assert.equal(storage.byteLength, 16)
} finally {
  port1.close()
  port2.close()
}
'ok'
