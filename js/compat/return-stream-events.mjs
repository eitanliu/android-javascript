export const streamEventFamily = [
  ['node:stream.EventEmitterAsyncResource', 'new stream.EventEmitterAsyncResource()，由 Stream 继承的构造器',
    'asyncId asyncResource triggerAsyncId emit emitDestroy addListener on once prependListener prependOnceListener ' +
    'removeListener off removeAllListeners listeners rawListeners eventNames listenerCount getMaxListeners setMaxListeners'],
]

// 通过 stream 的构造器创建资源，监听器应恢复注册资源时的存储和异步 ID，事件结束后恢复调用者。
export async function collectStreamEvents(require, capture) {
  const assert = require('node:assert/strict')
  const hooks = require('node:async_hooks')
  const stream = require('node:stream')
  const Type = stream.EventEmitterAsyncResource
  assert.equal(Object.getPrototypeOf(stream).EventEmitterAsyncResource, Type)
  assert.equal(Object.hasOwn(stream, 'EventEmitterAsyncResource'), false)
  const storage = new hooks.AsyncLocalStorage()
  const released = Promise.withResolvers()
  let id
  const hook = hooks.createHook({
    destroy(resourceId) {
      if (resourceId === id) released.resolve(resourceId)
    },
  })
  hook.enable()
  let emitter
  try {
    emitter = storage.run('owner', () => new Type({
      name: 'stream-emitter', triggerAsyncId: 23, requireManualDestroy: true,
    }))
    const mark = capture('node:stream.EventEmitterAsyncResource', emitter)
    id = emitter.asyncId
    assert.ok(Number.isSafeInteger(id) && id > 0)
    assert.equal(emitter.asyncResource.eventEmitter, emitter)
    assert.equal(emitter.asyncResource.asyncId(), id)
    assert.equal(emitter.triggerAsyncId, 23)
    mark('asyncId', 'asyncResource', 'triggerAsyncId')
    const event = Symbol('data')
    const calls = []
    function record(value) {
      assert.equal(this, emitter)
      assert.equal(storage.getStore(), 'owner')
      assert.equal(hooks.executionAsyncId(), id)
      assert.equal(hooks.executionAsyncResource(), emitter.asyncResource)
      assert.equal(hooks.triggerAsyncId(), 23)
      calls.push(value)
    }
    const first = () => calls.push('first')
    const last = () => calls.push('last')
    assert.equal(emitter.setMaxListeners(7), emitter)
    assert.equal(emitter.getMaxListeners(), 7)
    assert.equal(emitter.addListener(event, record), emitter)
    assert.equal(emitter.on(event, last), emitter)
    assert.equal(emitter.prependListener(event, first), emitter)
    assert.equal(emitter.once(event, last), emitter)
    assert.equal(emitter.prependOnceListener(event, record), emitter)
    assert.deepEqual(emitter.eventNames(), [event])
    assert.equal(emitter.listenerCount(event, record), 2)
    assert.deepEqual(emitter.listeners(event), [record, first, record, last, last])
    const wrappers = emitter.rawListeners(event)
    assert.equal(wrappers[0].listener, record)
    assert.equal(wrappers[4].listener, last)
    mark('setMaxListeners', 'getMaxListeners', 'addListener', 'on', 'once', 'prependListener', 'prependOnceListener',
      'eventNames', 'listenerCount', 'listeners', 'rawListeners')
    storage.run('caller', () => {
      assert.equal(emitter.emit(event, 'data'), true)
      assert.equal(storage.getStore(), 'caller')
    })
    assert.deepEqual(calls, ['data', 'first', 'data', 'last', 'last'])
    assert.equal(emitter.removeListener(event, first), emitter)
    assert.equal(emitter.off(event, last), emitter)
    assert.deepEqual(emitter.listeners(event), [record])
    assert.equal(emitter.removeAllListeners(event), emitter)
    assert.equal(emitter.emit(event), false)
    assert.throws(() => emitter.once(event, 1), { code: 'ERR_INVALID_ARG_TYPE' })
    assert.throws(() => emitter.setMaxListeners(-1), { code: 'ERR_OUT_OF_RANGE' })
    mark('emit', 'removeListener', 'off', 'removeAllListeners')
    assert.equal(emitter.emitDestroy(), undefined)
    emitter = undefined
    assert.equal(await released.promise, id)
    mark('emitDestroy')
  } finally {
    emitter?.emitDestroy()
    hook.disable()
    storage.disable()
  }
}

// 继承的静态方法需用构造器作接收者。不能用 events 的同名函数或实例的 on/once 代替。
async function statics(require) {
  const assert = require('node:assert/strict')
  const stream = require('node:stream')
  const events = require('node:events')
  const esm = await import('node:stream')
  const Type = stream.EventEmitterAsyncResource
  assert.equal(Object.hasOwn(stream, 'EventEmitterAsyncResource'), false)
  assert.equal(Object.hasOwn(esm, 'EventEmitterAsyncResource'), false)
  assert.equal(esm.default.EventEmitterAsyncResource, Type)
  assert.equal(Object.getPrototypeOf(stream), events.EventEmitter)
  assert.equal(Type, events.EventEmitterAsyncResource)
  assert.equal(Object.getPrototypeOf(Type), events.EventEmitter)
  assert.equal(Object.getPrototypeOf(Type.prototype), events.EventEmitter.prototype)
  assert.equal(Type.EventEmitter, events.EventEmitter)
  assert.equal(Type.EventEmitterAsyncResource, Type)
  assert.equal(Type.captureRejections, false)
  assert.equal(Type.defaultMaxListeners, 10)
  assert.equal(Type.captureRejectionSymbol, Symbol.for('nodejs.rejection'))
  assert.equal(Type.errorMonitor, events.errorMonitor)
  assert.throws(() => new Type(), { code: 'ERR_INVALID_ARG_TYPE' })
  const other = new Type.EventEmitter()
  const source = new Type.EventEmitterAsyncResource({ name: 'stream-static', captureRejections: true })
  try {
    assert.ok(other instanceof events.EventEmitter)
    assert.ok(source instanceof Type)
    Type.setMaxListeners(5, source, other)
    assert.equal(Type.getMaxListeners(source), 5)
    assert.equal(other.getMaxListeners(), 5)
    assert.equal(Type.defaultMaxListeners, 10)
    const done = Type.once(source, 'item')
    const values = Type.on(source, 'item', { close: ['finish'] })
    assert.equal(Type.listenerCount(source, 'item'), 2)
    assert.equal(Type.getEventListeners(source, 'item').length, 2)
    source.emit('item', 1, 2)
    source.emit('finish')
    assert.deepEqual(await done, [1, 2])
    assert.deepEqual((await values.next()).value, [1, 2])
    assert.equal((await values.next()).done, true)
    assert.deepEqual(Type.getEventListeners(source, 'item'), [])
    const controller = new AbortController()
    let count = 0
    const listener = Type.addAbortListener(controller.signal, () => { count++ })
    const aborted = Type.once(source, 'cancel', { signal: controller.signal })
    controller.abort('stop')
    await assert.rejects(aborted, { code: 'ABORT_ERR', cause: 'stop' })
    listener[Symbol.dispose]()
    assert.equal(count, 1)
    assert.equal(Type.listenerCount(source, 'cancel'), 0)
    const order = []
    source.once(Type.errorMonitor, error => order.push(error.message))
    source.once('error', () => order.push('handled'))
    source.emit('error', new Error('observed'))
    assert.deepEqual(order, ['observed', 'handled'])
    const rejected = Promise.withResolvers()
    const failure = new Error('failed listener')
    source[Type.captureRejectionSymbol] = (...args) => rejected.resolve(args)
    source.once('fail', () => Promise.reject(failure))
    source.emit('fail', 123)
    assert.deepEqual(await rejected.promise, [failure, 'fail', 123])
  } finally {
    source.emitDestroy()
  }
  return 'ok'
}

export function streamEventCases() {
  const id = 'behavior/source-stream-emitter-resource'
  const sourceVerificationTypes = {}
  for (const [type, names] of Object.entries({
    factory: ['EventEmitter'],
    getter: ['EventEmitterAsyncResource', 'captureRejections', 'defaultMaxListeners'],
    value: ['captureRejectionSymbol', 'errorMonitor'],
    call: ['addAbortListener', 'getEventListeners', 'getMaxListeners', 'listenerCount', 'on', 'once', 'setMaxListeners'],
  })) {
    for (const name of names) sourceVerificationTypes['node:stream.EventEmitterAsyncResource.' + name] = type
  }
  return [{
    id, filename: id + '.cjs', category: 'behavior', modules: ['node:stream', 'node:events'],
    apis: Object.keys(sourceVerificationTypes), sourceVerificationTypes,
    source: 'return await (' + statics.toString() + ')(require)',
  }]
}
