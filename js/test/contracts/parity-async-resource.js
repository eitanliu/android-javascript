const assert = require('node:assert/strict')
const { EventEmitter, EventEmitterAsyncResource: Resource } = require('node:events')
assert.throws(() => new Resource(), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => new Resource({ name: 'x', triggerAsyncId: -3 }), { code: 'ERR_INVALID_ASYNC_ID' })
const emitter = new Resource({ name: 'parent', triggerAsyncId: 42, requireManualDestroy: true })
assert.ok(emitter instanceof EventEmitter)
assert.equal(emitter.triggerAsyncId, 42)
assert.equal(emitter.asyncResource.eventEmitter, emitter)
assert.equal(emitter.asyncResource.asyncId(), emitter.asyncId)
let child
emitter.once('create', function (value) {
  assert.equal(this, emitter)
  assert.equal(value, 7)
  child = new Resource('nested')
})
assert.equal(emitter.emit('create', 7), true)
assert.equal(child.triggerAsyncId, emitter.asyncId)
assert.notEqual(child.asyncId, emitter.asyncId)
const bound = child.asyncResource.bind(function (n) {
  return [this.value + n, new Resource('child').triggerAsyncId]
}, { value: 6 })
assert.equal(bound.length, 1)
assert.deepStrictEqual(bound(4), [10, child.asyncId])
assert.throws(() => child.asyncResource.runInAsyncScope(() => { throw Error('test') }), /test/)
assert.notEqual(new Resource('after').triggerAsyncId, child.asyncId)
class Named extends Resource {}
assert.ok(new Named().asyncId > 0)
assert.equal(emitter.emitDestroy(), undefined)
assert.equal(child.asyncResource.emitDestroy(), child.asyncResource)
'ok'
