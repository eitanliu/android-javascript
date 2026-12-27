const assert = require('node:assert/strict')
const { AsyncLocalStorage } = require('node:async_hooks')
const { scheduler } = require('node:timers/promises')
const timers = require('node:timers')

// 普通调用与构造调用注册同类句柄，清理函数的构造调用则返回自己的空实例。
for (const kind of ['Timeout', 'Interval', 'Immediate']) {
  const start = globalThis['set' + kind]
  const stop = globalThis['clear' + kind]
  for (const [name, method] of [['set' + kind, start], ['clear' + kind, stop]]) {
    assert.equal(method, timers[name])
    assert.equal(method.name, name)
    assert.equal(method.prototype.constructor, method)
    assert.deepEqual(Object.getOwnPropertyDescriptor(method, 'prototype'), {
      value: method.prototype, writable: true, enumerable: false, configurable: false,
    })
  }
  assert.throws(() => new start(null), {
    name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE',
    message: 'The "callback" argument must be of type function. Received null',
  })
  const canceled = start(() => assert.fail('canceled ' + kind), 1)
  const disposed = new stop(canceled)
  assert.ok(disposed instanceof stop)
  assert.deepEqual(Reflect.ownKeys(disposed), [])
  assert.equal(canceled._destroyed, true)
  assert.equal(canceled[Symbol.dispose](), undefined)
  const args = kind === 'Immediate' ? [kind] : [1, kind]
  let handle
  const done = new Promise(resolve => {
    handle = new start(function (label) {
      resolve([label, this === handle, stop(this)])
    }, ...args)
  })
  try {
    assert.ok(!(handle instanceof start))
    assert.equal(handle.constructor, canceled.constructor)
    assert.deepEqual(await done, [kind, true, undefined])
  } finally {
    handle[Symbol.dispose]()
  }
}

// 同一组注册中交叉清理不同类型的句柄，检查回调接收者、上下文、构造名和引用状态。
const stores = new AsyncLocalStorage()
const seen = await stores.run('registered', () => Promise.all([
  new Promise(resolve => {
    const handle = timers.setImmediate(function () {
      resolve([this === handle, this.constructor.name, stores.getStore(), this.ref().hasRef()])
    })
    clearInterval(handle)
    clearTimeout(handle)
  }),
  new Promise(resolve => {
    const handle = timers.setTimeout(function () {
      resolve([this === handle, this.constructor.name, stores.getStore(), this.hasRef()])
    }, 1)
    clearImmediate(handle)
    clearImmediate(Number(handle))
    clearTimeout('0' + Number(handle))
  }),
]))
assert.deepEqual(seen, [[true, 'Immediate', 'registered', false], [true, 'Timeout', 'registered', true]])
assert.equal(stores.getStore(), undefined)
assert.notEqual(timers.clearTimeout, timers.clearInterval)
assert.notEqual(timers.clearImmediate, timers.clearTimeout)

// 清除后的 Immediate 不能重新保活，Timeout 与 Interval 继续允许交叉清理。
let fired = 0
const cancelled = setImmediate(() => fired++)
cancelled[Symbol.dispose]()
assert.equal(cancelled.ref().hasRef(), false)
const repeated = setInterval(() => fired++, 1)
clearTimeout(String(repeated))
clearInterval(setTimeout(() => fired++, 1))

// 校验 Scheduler 的非法构造、错误接收者和合法的继承接收者。
assert.equal(scheduler.constructor.name, 'Scheduler')
assert.throws(() => new scheduler.constructor(scheduler.constructor), {
  name: 'TypeError', code: 'ERR_ILLEGAL_CONSTRUCTOR', message: 'Illegal constructor',
})
for (const method of [scheduler.wait, scheduler.yield]) {
  assert.throws(() => method.call({}, 1), {
    name: 'TypeError', code: 'ERR_INVALID_THIS', message: 'Value of "this" must be of type Scheduler',
  })
  assert.equal(await method.call(Object.create(scheduler), 1), undefined)
}
assert.equal(fired, 0)
'ok'
