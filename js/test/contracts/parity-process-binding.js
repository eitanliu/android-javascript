const assert = require('node:assert/strict')
const proc = require('node:process')
const { Buffer: Bytes } = require('node:buffer')
const { asyncWrapProviders } = require('node:async_hooks')

// 临时替换全局绑定，模块仍持有会话初始化时的对象。
assert.equal(Object.prototype.toString.call(proc), '[object process]')
for (const key of ['pid', 'platform', 'arch', 'argv0', 'features']) {
  const descriptor = Object.getOwnPropertyDescriptor(proc, key)
  assert.equal(descriptor.writable, false)
  assert.equal(descriptor.enumerable, true)
  assert.equal(descriptor.configurable, !['argv0', 'features'].includes(key))
}
for (const name of ['process', 'Buffer']) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name)
  assert.equal(descriptor.enumerable, false)
  assert.equal(typeof descriptor.get, 'function')
  assert.equal(typeof descriptor.set, 'function')
}
let references
try {
  globalThis.process = {}
  globalThis.Buffer = {}
  references = [require('node:process'), require('node:buffer').Buffer]
} finally {
  globalThis.process = proc
  globalThis.Buffer = Bytes
}
assert.equal(references[0], proc)
assert.equal(references[1], Bytes)
assert.equal(Object.getPrototypeOf(asyncWrapProviders), null)
assert.ok(Object.isFrozen(asyncWrapProviders))
assert.equal(asyncWrapProviders.NONE, 0)
assert.equal(asyncWrapProviders.PROMISE, 27)
assert.equal(asyncWrapProviders.TCPWRAP, 40)

// 相对时间必须使用二元数组，纳秒部分向秒借位后仍处于标准范围。
for (const value of [null, {}, 'time']) {
  assert.throws(() => proc.hrtime(value), { code: 'ERR_INVALID_ARG_TYPE' })
}
for (const value of [[], [0], [0, 0, 0]]) {
  assert.throws(() => proc.hrtime(value), { code: 'ERR_OUT_OF_RANGE' })
}
const [seconds, nanos] = proc.hrtime(proc.hrtime())
assert.ok(seconds >= 0 && nanos >= 0 && nanos < 1e9)
assert.equal(typeof proc.hrtime.bigint(), 'bigint')

// 字符串、选项对象和已有错误共用一次 nextTick，内部弃用警告不能再排第二次。
const emit = proc.emitWarning
for (const args of [[null], [{}], ['bad', 1], ['bad', 'Warning', 1]]) {
  assert.throws(() => emit(...args), { code: 'ERR_INVALID_ARG_TYPE' })
}
const warnings = []
const record = warning => warnings.push(warning)
const original = new Error('existing')
proc.on('warning', record)
try {
  emit('plain')
  emit('coded', 'Example', 'W1')
  emit('details', { type: 'Custom', code: 'W2', detail: 'extra' })
  emit(original)
  assert.throws(() => assert.fail('one', 'two'), { code: 'ERR_ASSERTION' })
  assert.throws(() => assert.fail('one', 'two'), { code: 'ERR_ASSERTION' })
  assert.equal(warnings.length, 0)
  proc.nextTick(() => warnings.push('tick'))
  await new Promise(resolve => setImmediate(resolve))
} finally {
  proc.off('warning', record)
}
assert.equal(warnings.length, 6)
assert.equal(warnings[0].name, 'Warning')
assert.equal(warnings[1].code, 'W1')
assert.equal(warnings[1].name, 'Example')
assert.equal(warnings[2].name, 'Custom')
assert.equal(warnings[2].detail, 'extra')
assert.equal(warnings[2].code, 'W2')
assert.equal(warnings[3], original)
assert.equal(warnings[4].code, 'DEP0094')
assert.equal(warnings[5], 'tick')
'ok'
