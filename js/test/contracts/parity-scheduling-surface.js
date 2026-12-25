const assert = require('node:assert/strict')
const timers = require('node:timers')
const promised = require('node:timers/promises')
const { promisify } = require('node:util')
const diagnostics = require('node:diagnostics_channel')
const { AsyncLocalStorage } = require('node:async_hooks')
const mod = require('node:module')
const esm = await import('node:module')

// 包装器只在 CommonJS 或 ESM 默认导出上可见。
assert.equal(esm.default, mod)
assert.equal('wrap' in esm, false)
assert.equal('wrapper' in esm, false)
assert.equal(esm.default.wrap('return 42'), mod.wrapper[0] + 'return 42' + mod.wrapper[1])
assert.equal(mod.Module, mod)
for (const key of ['cpuUsage', 'threadCpuUsage', 'chdir']) assert.equal(process[key].length, 1)

// 在明确禁用编译缓存时检查状态、参数校验与无目录副作用。
const disabled = process.env.NODE_DISABLE_COMPILE_CACHE
try {
  process.env.NODE_DISABLE_COMPILE_CACHE = '1'
  assert.equal(mod.getCompileCacheDir(), undefined)
  assert.throws(() => mod.enableCompileCache({ directory: 1 }), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.deepEqual(mod.enableCompileCache(), {
    status: mod.constants.compileCacheStatus.DISABLED, message: 'Disabled by NODE_DISABLE_COMPILE_CACHE',
  })
  assert.deepEqual(mod.Module.enableCompileCache({ portable: true }), {
    status: mod.constants.compileCacheStatus.DISABLED, message: 'Disabled by NODE_DISABLE_COMPILE_CACHE',
  })
  assert.equal(mod.flushCompileCache(), undefined)
  assert.equal(mod.Module.flushCompileCache(), undefined)
  assert.equal(mod.Module.getCompileCacheDir(), undefined)
} finally {
  if (disabled === undefined) delete process.env.NODE_DISABLE_COMPILE_CACHE
  else process.env.NODE_DISABLE_COMPILE_CACHE = disabled
}

for (const [name, arity] of [['setImmediate', 1], ['setTimeout', 2]]) {
  const property = Object.getOwnPropertyDescriptor(timers[name], promisify.custom)
  assert.ok(property.enumerable && !property.configurable && !property.set)
  assert.equal(promisify(timers[name]), promised[name])
  assert.equal(timers.promises[name], promised[name])
  assert.equal(promised[name].length, arity)
  const args = name === 'setImmediate' ? ['value'] : [1, 'value']
  assert.equal(await promised[name](...args, { ref: true }), 'value')
  assert.equal(await timers.promises[name](...args, { ref: true }), 'value')
  await assert.rejects(timers.promises[name](...args, { ref: 1 }), { code: 'ERR_INVALID_ARG_TYPE' })
}

// 首次订阅、存储激活及最后一次移除都改变频道状态和公开方法。
const channel = diagnostics.channel(Symbol('state'))
const store = new AsyncLocalStorage()
const lengths = () => [channel.unsubscribe.length, channel.unbindStore.length, channel.publish.length]
const log = []
const record = value => log.push([value, store.getStore()])
assert.deepEqual(lengths(), [0, 0, 0])
assert.equal(channel.unsubscribe(record), false)
assert.equal(channel.unbindStore(store), false)
assert.equal(channel.publish(0), undefined)
channel.bindStore(store, value => value + 1)
channel.subscribe(record)
assert.deepEqual(lengths(), [1, 1, 1])
assert.equal(channel.runStores(41, () => store.getStore()), 42)
assert.equal(channel.unbindStore(store), true)
channel.publish(0)
assert.deepEqual(log, [[41, 42], [0, undefined]])
assert.equal(channel.unsubscribe(record), true)
assert.deepEqual(lengths(), [0, 0, 0])
'ok'
