const assert = require('node:assert/strict')
const { mock } = require('node:test')
const timers = require('node:timers')
const promised = require('node:timers/promises')
const clock = mock.timers
const original = { Date, setTimeout, setInterval, setImmediate, wait: promised.setTimeout, abort: AbortSignal.timeout }
const registrations = { setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate }
assert.equal(clock, mock.timers)
assert.throws(() => clock.tick(), { code: 'ERR_INVALID_STATE' })
assert.throws(() => clock.enable({ apis: ['unsupported'] }), { code: 'ERR_INVALID_ARG_VALUE' })
assert.throws(() => clock.enable({ now: -1 }), { code: 'ERR_INVALID_ARG_VALUE' })

// 局部替换 Date。普通调用、无参数构造与显式日期构造保持各自语义。
clock.enable({ apis: ['Date'], now: new Date(1234) })
try {
  assert.equal(setTimeout, original.setTimeout)
  assert.equal(Date.isMock, true)
  assert.equal(Date.now(), 1234)
  assert.equal(Date(), new original.Date(1234).toString())
  assert.equal(new Date().getTime(), 1234)
  assert.equal(new Date(9).getTime(), 9)
  assert.equal(Date.parse('1970-01-01T00:00:01Z'), 1000)
  clock.tick()
  assert.equal(Date.now(), 1235)
  assert.throws(() => clock.enable(), { code: 'ERR_INVALID_STATE' })
} finally {
  clock[Symbol.dispose]()
}

// 重复定时器补齐已到期的次数，回调内注销不影响同一时刻的其他句柄。
clock.enable()
try {
  // 启用模拟时钟才会替换为不可构造的绑定函数。复原后仍应使用原有函数和原型。
  for (const name of Object.keys(registrations)) {
    const method = globalThis[name]
    const expected = name.startsWith('clear') ? 'bound #clearTimer' :
      name === 'setImmediate' ? 'bound #setImmediate' : 'bound #createTimer'
    assert.equal(method.name, expected)
    assert.equal(timers[name].name, expected)
    assert.equal(method === timers[name], name !== 'setImmediate')
    assert.equal(Object.hasOwn(method, 'prototype'), false)
    assert.throws(() => new method(() => {}, 1), TypeError)
  }
  const calls = []
  const record = label => calls.push([label, Date.now()])
  const canceled = timers.setTimeout(record, 1, 'canceled')
  assert.equal(canceled.unref().refresh().ref(), canceled)
  canceled[Symbol.dispose]()
  const repeating = setInterval(() => {
    record('repeat')
    if (calls.filter(([label]) => label === 'repeat').length === 2) clearInterval(repeating)
  }, 3)
  setTimeout(record, 6, 'first')
  timers.setTimeout(record, 6, 'second')
  timers.setImmediate(record, 'immediate')
  clock.tick(0)
  assert.deepEqual(calls, [['immediate', 0]])
  clock.setTime(6)
  assert.equal(calls.length, 1)
  clock.tick(0)
  assert.deepEqual(calls, [['immediate', 0], ['repeat', 6], ['repeat', 6], ['first', 6], ['second', 6]])
  clock.setTime(1)
  setTimeout(record, 4, 'next')
  clock.runAll()
  assert.deepEqual(calls.at(-1), ['next', 5])

  // Promise、异步迭代器、调度器和超时信号由同一时钟驱动。
  const immediate = promised.setImmediate('now')
  const timeout = timers.promises.setTimeout(4, 'later')
  const scheduled = promised.scheduler.wait(4)
  const interval = promised.setInterval(2, 'item')
  const first = interval.next()
  const second = interval.next()
  const signal = AbortSignal.timeout(4)
  clock.tick(0)
  assert.equal(await immediate, 'now')
  clock.tick(3)
  assert.equal(signal.aborted, false)
  clock.tick(1)
  assert.equal(signal.aborted, true)
  assert.equal(await timeout, 'later')
  assert.equal(await scheduled, undefined)
  assert.deepEqual(await first, { value: 'item', done: false })
  assert.deepEqual(await second, { value: 'item', done: false })
  await interval.return()
  const controller = new AbortController()
  const pending = promised.setTimeout(5, null, { signal: controller.signal })
  controller.abort('cancel')
  await assert.rejects(pending, { name: 'AbortError', code: 'ABORT_ERR', cause: 'cancel' })
  setTimeout(() => assert.fail('timer survived reset'), 1)
} finally {
  mock.reset()
}
for (const [name, method] of Object.entries(registrations)) {
  assert.equal(globalThis[name], method)
  assert.equal(timers[name], method)
  assert.equal(method.prototype.constructor, method)
}
assert.equal(Date, original.Date)
assert.equal(setTimeout, original.setTimeout)
assert.equal(timers.setInterval, original.setInterval)
assert.equal(timers.setImmediate, original.setImmediate)
assert.equal(promised.setTimeout, original.wait)
assert.equal(AbortSignal.timeout, original.abort)
clock.enable({ apis: ['scheduler.wait'] })
try {
  assert.equal(setTimeout, original.setTimeout)
  const waiting = promised.scheduler.wait(8)
  clock.tick(8)
  await waiting
} finally {
  clock.reset()
}
'ok'
