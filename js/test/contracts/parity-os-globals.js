const assert = require('node:assert/strict')
const os = require('node:os')
const perf = require('node:perf_hooks')

// 查询函数按实际返回类型转换。动态计数只验证类型，避免在两次采样之间发生变化。
for (const name of [
  'arch', 'availableParallelism', 'endianness', 'freemem', 'homedir', 'hostname', 'machine',
  'platform', 'release', 'tmpdir', 'totalmem', 'type', 'uptime', 'version',
]) {
  const query = os[name]
  const descriptor = Object.getOwnPropertyDescriptor(query, Symbol.toPrimitive)
  assert.ok(descriptor.configurable && descriptor.enumerable && descriptor.writable)
  assert.equal(descriptor.value.length, 0)
  assert.equal(typeof descriptor.value('number'), typeof query())
  if (name !== 'uptime' && name !== 'freemem') assert.equal(String(query), String(query()))
}
for (const name of ['EOL', 'devNull']) {
  const descriptor = Object.getOwnPropertyDescriptor(os, name)
  assert.ok(descriptor.configurable && descriptor.enumerable && !descriptor.writable)
}
assert.equal(os.EOL, process.platform === 'win32' ? '\r\n' : '\n')
assert.throws(() => {
  'use strict'
  os.EOL = 123
}, TypeError)
const eol = Object.getOwnPropertyDescriptor(os, 'EOL')
try {
  Object.defineProperty(os, 'EOL', { ...eol, value: 'separator' })
  assert.equal(os.EOL, 'separator')
} finally {
  Object.defineProperty(os, 'EOL', eol)
}
assert.equal(os.userInfo.length, 1)
assert.ok(Buffer.isBuffer(os.userInfo({ encoding: 'buffer' }).username))
assert.throws(() => os.userInfo({
  get encoding() {
    throw new Error('encoding')
  },
}), /encoding/)
const prior = process.env.TMPDIR
try {
  process.env.TMPDIR = '/work/temp/'
  assert.equal(os.tmpdir(), '/work/temp')
  assert.equal(String(os.tmpdir), '/work/temp')
} finally {
  if (prior === undefined) delete process.env.TMPDIR
  else process.env.TMPDIR = prior
}

// 发行信息可选，平台和并行度始终对应当前会话。
assert.throws(() => new Navigator(), { code: 'ERR_ILLEGAL_CONSTRUCTOR' })
assert.ok(navigator instanceof Navigator)
assert.equal(navigator.hardwareConcurrency, os.availableParallelism())
assert.equal(navigator.languages, navigator.languages)
assert.ok(Object.isFrozen(navigator.languages))
assert.deepEqual(navigator.languages, [navigator.language])
assert.equal(navigator.userAgent, process.versions.node ? 'Node.js/' + process.versions.node.split('.')[0] : process.release.name)
if (process.platform === 'android') assert.equal(navigator.platform, 'Android ' + process.arch)
const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
assert.ok(nav.configurable && nav.enumerable && !nav.set)
for (const key of ['hardwareConcurrency', 'language', 'languages', 'userAgent', 'platform']) {
  const getter = Object.getOwnPropertyDescriptor(Navigator.prototype, key).get
  assert.throws(() => getter.call({}), TypeError)
}

// 全局构造器与模块引用保持一致，重新绑定全局对象不修改模块对象。
for (const key of [
  'Performance', 'PerformanceEntry', 'PerformanceMark', 'PerformanceMeasure',
  'PerformanceObserver', 'PerformanceObserverEntryList', 'PerformanceResourceTiming',
]) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)
  assert.equal(descriptor.value, perf[key])
  assert.ok(descriptor.configurable && descriptor.writable && !descriptor.enumerable)
}
assert.equal(globalThis.performance, perf.performance)
assert.ok(perf.performance instanceof Performance)
const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance')
assert.equal(typeof descriptor.get, 'function')
assert.equal(typeof descriptor.set, 'function')
try {
  globalThis.performance = undefined
  assert.equal(globalThis.performance, undefined)
  assert.equal(typeof perf.performance.now(), 'number')
} finally {
  globalThis.performance = perf.performance
}
'ok'
