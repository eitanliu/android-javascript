const assert = require('node:assert/strict')
const { EventEmitter, EventEmitterAsyncResource: Resource } = require('node:events')
assert.throws(() => new Resource(), {
  code: 'ERR_INVALID_ARG_TYPE', message: 'The "options.name" property must be of type string. Received undefined',
})
assert.throws(() => new Resource({ name: 7 }), {
  code: 'ERR_INVALID_ARG_TYPE', message: 'The "options.name" property must be of type string. Received type number (7)',
})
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
assert.throws(() => new Named({ name: 7 }), {
  code: 'ERR_INVALID_ARG_TYPE', message: 'The "type" argument must be of type string. Received type number (7)',
})
assert.equal(emitter.emitDestroy(), undefined)
assert.equal(child.asyncResource.emitDestroy(), child.asyncResource)
const hooks = require('node:async_hooks')
assert.ok(child.asyncResource instanceof hooks.AsyncResource)
assert.equal(child.asyncResource.constructor.name, 'EventEmitterReferencingAsyncResource')
const resourceNames = new Map()
const namesHook = hooks.createHook({
  init(id, name) { resourceNames.set(id, name) },
}).enable()
try {
  for (const [item, expected] of [
    [new Named({ name: '' }), 'Named'],
    [new Named('explicit'), 'explicit'],
    [new Resource({ name: '' }), 'EventEmitterAsyncResource'],
  ]) {
    assert.equal(resourceNames.get(item.asyncId), expected)
    item.emitDestroy()
  }
} finally {
  namesHook.disable()
}
assert.throws(() => hooks.createHook({ init: true }), { code: 'ERR_ASYNC_CALLBACK' })
assert.throws(() => new hooks.AsyncResource('x', -2), { code: 'ERR_INVALID_ASYNC_ID' })
const store = new hooks.AsyncLocalStorage({ defaultValue: 'outside', name: 'request' })
assert.equal(store.name, 'request')
const trace = []
let tracked
const hook = hooks.createHook({
  init(id, type, trigger) {
    if (type !== 'SessionRequest') return
    tracked = id
    trace.push(['init', trigger])
  },
  before(id) {
    if (id === tracked) trace.push('before')
  },
  after(id) {
    if (id === tracked) trace.push('after')
  },
  destroy(id) {
    if (id === tracked) trace.push('destroy')
  },
})
assert.equal(hook.enable(), hook)
try {
  const target = store.run('request-1', () => new Resource({
    name: 'SessionRequest', triggerAsyncId: 81, requireManualDestroy: true,
  }))
  assert.equal(target.asyncId, tracked)
  assert.equal(store.getStore(), 'outside')
  let pending
  let restore
  target.once('accept', () => {
    assert.equal(hooks.executionAsyncResource(), target.asyncResource)
    assert.equal(hooks.executionAsyncId(), tracked)
    assert.equal(hooks.triggerAsyncId(), 81)
    assert.equal(store.getStore(), 'request-1')
    assert.equal(store.exit(() => store.getStore()), undefined)
    restore = hooks.AsyncLocalStorage.snapshot()
    pending = [queueMicrotask, process.nextTick, setTimeout, setImmediate].map(schedule => new Promise(resolve => {
      schedule(function () {
        const child = new Resource('timer-child')
        resolve([store.getStore(), hooks.triggerAsyncId(), child.triggerAsyncId === hooks.executionAsyncId()])
        child.emitDestroy()
      })
    }))
  })
  store.run('other', () => {
    target.emit('accept')
    assert.equal(store.getStore(), 'other')
  })
  assert.equal(restore(() => store.getStore()), 'request-1')
  target.emitDestroy()
  for (const entry of await Promise.all(pending)) assert.deepStrictEqual(entry, ['request-1', tracked, true])
  await new Promise(resolve => setImmediate(resolve))
  assert.deepStrictEqual(trace, [['init', 81], 'before', 'after', 'destroy'])
  assert.equal(store.getStore(), 'outside')
  const scope = store.withScope('nested')
  assert.equal(store.getStore(), 'nested')
  const read = hooks.AsyncLocalStorage.bind(() => store.getStore())
  scope[Symbol.dispose]()
  assert.equal(store.getStore(), 'outside')
  assert.equal(read(), 'nested')
} finally {
  assert.equal(hook.disable(), hook)
  store.disable()
}
'ok'
