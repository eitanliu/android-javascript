const assert = require('node:assert/strict')
const seen = []
const record = warning => seen.push(warning.name)
process.on('warning', record)
try {
  for (const delay of [undefined, 0, -2, -1, NaN, NaN, 2 ** 31, Infinity]) {
    const timer = setTimeout(() => assert.fail('cleared timer'), delay)
    assert.equal(timer._idleTimeout, 1)
    assert.equal(timer._destroyed, false)
    clearTimeout(timer)
    assert.equal(timer._destroyed, true)
    assert.equal(timer._idleTimeout, -1)
    assert.equal(timer._onTimeout, undefined)
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(seen, ['TimeoutNegativeWarning', 'TimeoutNaNWarning', 'TimeoutOverflowWarning', 'TimeoutOverflowWarning'])
} finally {
  process.off('warning', record)
}

// 到期后 refresh 应重新启用原回调，显式取消后则不得重新保活。
let calls = 0
const timer = setTimeout(() => calls++, 1.5)
assert.equal(timer._idleTimeout, 1.5)
await new Promise(resolve => setTimeout(resolve, 15))
assert.equal(calls, 1)
assert.equal(timer._destroyed, true)
assert.equal(timer.refresh(), timer)
assert.equal(timer._destroyed, false)
clearTimeout(timer)
timer.refresh()
assert.equal(timer._destroyed, true)
assert.throws(() => setTimeout(() => {}, 1n), TypeError)

// 两种计时句柄各自提供引用方法。取消后 Timeout 的标记可写，Immediate 不得重新保活。
const immediate = setImmediate(() => assert.fail('cancelled immediate ran'))
const timeout = setTimeout(() => assert.fail('cancelled timeout ran'), 1000)
for (const handle of [timeout, immediate]) {
  const proto = Object.getPrototypeOf(handle)
  assert.equal(Object.getPrototypeOf(proto), Object.prototype)
  assert.equal(proto.constructor.length, handle === timeout ? 5 : 2)
  for (const name of ['ref', 'unref', 'hasRef']) {
    const method = proto[name]
    assert.equal(Object.hasOwn(proto, name), true)
    assert.equal(Object.prototype.propertyIsEnumerable.call(proto, name), false)
    assert.throws(() => method(), TypeError)
    assert.throws(() => Reflect.construct(Object, [], method), TypeError)
  }
  assert.equal(proto.unref.call(handle), handle)
  assert.equal(proto.hasRef.call(handle), false)
  assert.equal(proto.ref.call(handle), handle)
  assert.equal(proto.hasRef.call(handle), true)
  const dispose = proto[Symbol.dispose]
  assert.equal(Object.prototype.propertyIsEnumerable.call(proto, Symbol.dispose), true)
  assert.equal(dispose.call(handle), undefined)
  assert.equal(handle.ref().hasRef(), handle === timeout)
}
assert.notEqual(timeout.ref, immediate.ref)
assert.deepEqual(Object.keys(timeout.constructor.prototype), ['close'])

// 直接构造的 Timeout 等到 refresh 后才调度。Immediate 构造时入队，执行回调时已释放引用。
const fired = []
const direct = new timeout.constructor(function (value) {
  fired.push([this === direct, value, this.hasRef()])
}, 1, ['timeout'], false, false)
const queued = new immediate.constructor(function (value) {
  fired.push([this === queued, value, this.hasRef()])
}, ['immediate'])
assert.equal(direct.hasRef(), false)
assert.equal(queued.hasRef(), true)
await new Promise(resolve => setTimeout(resolve, 15))
assert.deepEqual(fired, [[true, 'immediate', false]])
assert.equal(direct.refresh().ref(), direct)
await new Promise(resolve => setTimeout(resolve, 15))
assert.deepEqual(fired, [[true, 'immediate', false], [true, 'timeout', true]])
direct.close()
'ok'
