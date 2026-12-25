const assert = require('node:assert/strict')
const dc = require('node:diagnostics_channel')

// 频道名按 Symbol 身份区分，最后一次解绑后可重订，发布期间使用已经开始分发的快照。
const name = Symbol('status')
const item = dc.channel(name)
assert.notEqual(item, dc.channel(Symbol('status')))
assert.equal(dc.channel(name), item)
assert.throws(() => dc.channel(null), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => item.subscribe(null), { code: 'ERR_INVALID_ARG_TYPE' })
assert.equal(dc.hasSubscribers(name), false)
const observed = []
function second(value, channel) {
  assert.equal(channel, name)
  observed.push(value)
}
function first() {
  item.unsubscribe(second)
}
item.subscribe(first)
item.subscribe(second)
assert.equal(item instanceof dc.Channel, true)
item.publish(1)
item.publish(2)
assert.equal(item.unsubscribe(first), true)
assert.equal(item.hasSubscribers, false)
dc.subscribe(name, second)
item.publish(3)
assert.equal(dc.unsubscribe(name, second), true)
assert.deepEqual(observed, [1, 3])

// 开始时没有订阅时保持同步返回和原 Promise 身份，中途新增的订阅不能收到半次追踪。
const trace = dc.tracingChannel('workflow')
const counts = []
const listeners = {
  start: obj => counts.push(['start', Object.getPrototypeOf(obj)]),
  end: obj => counts.push(['end', obj.result]),
  asyncStart: obj => counts.push(['asyncStart', obj.result]),
  asyncEnd: obj => counts.push(['asyncEnd', obj.result]),
}
const native = Promise.resolve(42)
assert.equal(trace.tracePromise(() => native), native)
assert.equal(trace.tracePromise(() => 7), 7)
assert.equal(trace.traceCallback(() => 11), 11)
trace.traceSync(() => trace.subscribe(listeners))
assert.deepEqual(counts, [])
assert.throws(() => trace.traceCallback(() => {}, 0, {}, null, 1), { code: 'ERR_INVALID_ARG_TYPE' })
assert.equal(await trace.tracePromise(async () => 42), 42)
assert.deepEqual(counts, [['start', null], ['end', undefined], ['asyncStart', 42], ['asyncEnd', 42]])
assert.equal(trace.unsubscribe(listeners), true)
assert.equal(trace.hasSubscribers, false)
assert.equal(Object.getOwnPropertyDescriptor(trace, 'start').writable, false)
assert.throws(() => dc.tracingChannel(0), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => dc.tracingChannel({ start: false }), { code: 'ERR_INVALID_ARG_TYPE' })
'ok'
