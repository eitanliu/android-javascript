const assert = require('node:assert/strict')
const { mock } = require('node:test')
assert.equal(mock, require('node:test').mock)
assert.equal(mock.constructor.name, 'MockTracker')
const empty = mock.fn()
assert.equal(empty.name, 'original')
assert.equal(empty(), undefined)
assert.equal(empty.mock.constructor.name, 'MockFunctionContext')

// 代理保留原函数签名。每次读取返回独立的历史数组，异常对象和 Promise 保留原始引用。
function sum(a, b) {
  return a + b
}
const fn = mock.fn(sum, (a, b) => a - b, { times: 3 })
assert.equal(fn.name, sum.name)
assert.equal(fn.length, sum.length)
const receiver = {}
assert.equal(fn.call(receiver, 4, 1), 3)
const first = fn.mock.calls[0]
assert.equal(Object.getPrototypeOf(first), null)
assert.deepEqual(Object.keys(first), ['arguments', 'error', 'result', 'stack', 'target', 'this'])
assert.equal(first.this, receiver)
assert.deepEqual(first.arguments, [4, 1])
assert.equal(first.result, 3)
assert.equal(first.error, undefined)
assert.equal(first.target, undefined)
assert.ok(first.stack instanceof Error)
fn.mock.calls.pop()
assert.equal(fn.mock.callCount(), 1)
const failure = new Error('failure')
fn.mock.mockImplementationOnce(() => { throw failure })
const pending = Promise.resolve(7)
fn.mock.mockImplementationOnce(() => pending, 2)
assert.throws(() => fn(), error => error === failure)
assert.equal(fn.mock.calls[1].error, failure)
assert.equal(fn(), pending)
assert.equal(fn.mock.calls[2].result, pending)
assert.equal(fn(4, 1), 5)
assert.throws(() => fn.mock.mockImplementationOnce(sum, 2), { code: 'ERR_OUT_OF_RANGE' })
fn.mock.resetCalls()
fn.mock.mockImplementation(() => 10)
assert.equal(fn(), 10)
assert.equal(fn.mock.calls.length, 1)
fn.mock.restore()
assert.equal(fn(4, 1), 5)

// 构造调用保留 new.target 和返回实例。继承方法只在当前对象上拦截。
class Box {
  constructor(value) {
    this.value = value
  }
  read() {
    return this.value
  }
  get doubled() {
    return this.value * 2
  }
  set doubled(value) {
    this.value = value / 2
  }
}
const Ctor = mock.fn(Box)
const box = new Ctor(4)
assert.ok(box instanceof Box)
assert.equal(Ctor.mock.calls[0].target, Box)
assert.equal(Ctor.mock.calls[0].this, box)
assert.equal(Ctor.mock.calls[0].result, box)
const method = mock.method(box, 'read', () => 9, { times: 1 })
assert.equal(box.read(), 9)
assert.equal(box.read, Box.prototype.read)
assert.equal(Object.hasOwn(box, 'read'), true)
assert.equal(method.mock.calls[0].this, box)
const getter = mock.getter(box, 'doubled', () => 16)
assert.equal(box.doubled, 16)
assert.equal(getter.mock.calls[0].this, box)
getter.mock.restore()
const setter = mock.setter(box, 'doubled')
box.doubled = 12
assert.equal(box.read(), 6)
assert.deepEqual(setter.mock.calls[0].arguments, [12])
mock.reset()
assert.equal(box.doubled, 12)

// 属性按读写顺序编号。一次性替换可显式设为 undefined，恢复时保留描述符。
const key = Symbol('value')
const object = { [key]: 1 }
const tracked = mock.property(object, key, 2)
assert.equal(object[key], 2)
tracked.mock.mockImplementationOnce(3)
object[key] = 4
tracked.mock.mockImplementationOnce(undefined)
assert.equal(tracked[key], undefined)
assert.equal(object[key], 3)
assert.deepEqual(tracked.mock.accesses.map(({ type, value }) => [type, value]), [
  ['get', 2], ['set', 3], ['get', undefined], ['get', 3],
])
tracked.mock.resetAccesses()
assert.equal(tracked.mock.accessCount(), 0)
mock.restoreAll()
assert.equal(object[key], 1)
object[key] = 5
mock.reset()
assert.equal(object[key], 1)
object[key] = 6
mock.restoreAll()
assert.equal(object[key], 6)

assert.throws(() => mock.method({}, 'notFound'), { code: 'ERR_INVALID_ARG_VALUE' })
assert.throws(() => mock.getter(box, 'doubled', { getter: false }), { code: 'ERR_INVALID_ARG_VALUE' })
assert.throws(() => mock.fn({ times: 0 }), { code: 'ERR_OUT_OF_RANGE' })
assert.throws(() => mock.fn({ times: null }), { code: 'ERR_INVALID_ARG_TYPE' })
'ok'
