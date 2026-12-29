import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { compareReflection, mergeReflection, referenceModules, reflectionCases } from '../reflect.mjs'

const require = createRequire(import.meta.url)
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor

async function observe(ids, load = require) {
  const results = []
  for (const { id, source } of reflectionCases(ids)) {
    const stdout = await new AsyncFunction('require', source)(load)
    results.push({ id, status: 'pass', stdout })
  }
  return mergeReflection(results)
}

// 使用参考模块清单而非目标清单，保留 node: 专用名称。普通模块核对裸名与带前缀模块的身份。
test('referenceModuleIdentity', async () => {
  const modules = referenceModules()
  assert.ok(modules.includes('node:test/reporters'))
  assert.ok(modules.includes('node:fs/promises'))
  assert.ok(!modules.some(id => id.startsWith('node:_')))
  assert.equal(modules.length, new Set(modules).size)
  const snapshot = await observe(['node:fs', 'node:fs', 'node:sea'])
  assert.deepEqual(Object.keys(snapshot.modules), ['global', 'node:fs', 'node:sea'])
  assert.equal(snapshot.modules['node:fs'].sameRequire, true)
  assert.equal(snapshot.modules['node:fs'].sameImport, true)
  assert.equal(snapshot.modules['node:sea'].bare, false)
  assert.equal(snapshot.modules['node:sea'].sameRequire, undefined)
  assert.equal(snapshot.apis['node:fs.promises.readFile'].kind, 'function')
  assert.equal(snapshot.apis['node:fs.ReadStream.prototype.pipe'].inherited, true)
  assert.equal(snapshot.apis['global.queueMicrotask'].arity, 1)
})

// 记录公共描述符与稳定 Symbol 身份。不可移植私有符号和动态环境数据不进入结果。
test('publicDescriptorAndAncestry', async () => {
  const snapshot = await observe(['node:buffer', 'node:events', 'node:stream', 'node:process'])
  const { apis } = snapshot
  assert.equal(apis['node:buffer.Buffer.from'].arity, Buffer.from.length)
  assert.equal(apis['node:events.EventEmitter.prototype.on'].kind, 'function')
  assert.equal(apis['node:buffer.Buffer.prototype[Symbol.iterator]'].inherited, true)
  assert.equal(apis['node:stream.Readable.prototype[Symbol.asyncIterator]'].kind, 'function')
  assert.equal(apis['node:buffer.Buffer.prototype[Symbol.for("nodejs.util.inspect.custom")]'].kind, 'function')
  assert.equal(apis['node:process.exitCode'].getter, true)
  assert.equal(apis['node:process.exitCode'].setter, true)
  assert.equal(apis['node:process.exitCode'].writable, null)
  assert.ok(!Object.keys(apis).some(key => /node:process\.(env|config|argv)\./.test(key)))
  const same = compareReflection(snapshot, snapshot)
  assert.equal(same.summary.apis.total, same.summary.apis.matched)
})

// 普通 getter 和函数的自定义 length 属性不能因扫描触发，未知模块必须按参考清单进行探测。
test('preserveAccessors', async () => {
  let calls = 0
  const get = () => { calls++; throw Error('Getter invoked') }
  const fn = Object.defineProperty(() => {}, 'length', { get })
  const obj = { fn, [Symbol('private')]: 1, _secret: 2 }
  Object.defineProperty(obj, 'dangerous', { get })
  const snapshot = await observe(['node:example'], id => id === 'node:example' ? obj : require(id))
  assert.equal(snapshot.apis['node:example.fn'].arity, null)
  assert.equal(snapshot.apis['node:example.dangerous'].kind, 'accessor')
  assert.equal(snapshot.apis['node:example._secret'], undefined)
  assert.ok(!JSON.stringify(snapshot).includes('private'))
  assert.equal(calls, 0)
})

// 未完成或无效响应不能变为缺失。跨平台常量单独统计，同平台改值仍是结构差异。
test('distinguishUnavailableAndPlatformDifferences', async () => {
  const snapshot = await observe(['node:constants', 'node:fs', 'node:events'])
  const target = structuredClone(snapshot)
  target.apis['node:constants.O_DIRECTORY'].constant++
  target.apis['node:events.once'].arity++
  delete target.apis['node:fs.promises.readFile']
  delete target.apis['node:fs.promises'].esmKind
  const changed = compareReflection(snapshot, target)
  assert.equal(changed.apis['node:constants.O_DIRECTORY'].status, 'PARTIAL')
  assert.equal(changed.apis['node:events.once'].status, 'PARTIAL')
  assert.equal(changed.apis['node:fs.promises.readFile'].status, 'UNTESTED')
  target.platform = 'other'
  assert.equal(compareReflection(snapshot, target).apis['node:constants.O_DIRECTORY'].status, 'PLATFORM_LIMITED')
  const incomplete = mergeReflection([
    { id: 'reflect/node:events', status: 'crash' },
    { id: 'reflect/node:fs', status: 'pass', stdout: 'invalid' },
  ])
  assert.equal(incomplete.errors.length, 2)
  assert.equal(compareReflection(snapshot, incomplete).summary.apis.missing, 0)
  const absent = compareReflection(snapshot, { modules: { 'node:events': { available: false } }, apis: {} })
  assert.equal(absent.modules['node:events'].status, 'MISSING')
  assert.equal(absent.apis['node:events.once'].status, 'MISSING')
})
