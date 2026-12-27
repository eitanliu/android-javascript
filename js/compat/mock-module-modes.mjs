import { testModuleMocksFlag as flag } from './protocol.mjs'
const tracker = 'node:test.MockTracker.prototype.module'
const context = 'node:test.MockModuleContext'
const restore = context + '.prototype.restore'

// 未启用的会话不发布实验入口，不以事后修改的 execArgv 决定是否启用。
function disabled(require) {
  const assert = require('node:assert/strict')
  const api = require('node:test')
  assert.equal(Object.hasOwn(api, 'MockModuleContext'), false)
  assert.equal('module' in api.mock, false)
  return 'ok'
}

// ESM 的原引用不变，同步回调保留词法环境。静态重导入与动态导入都要走当前替身。
async function esm(require) {
  const assert = require('node:assert/strict')
  const api = require('node:test')
  const { mock } = api
  const source = 'data:text/javascript,export%20const%20n%3D10'
  const prior = await import(source)
  const calls = []
  const add = n => {
    calls.push(n)
    return n + 1
  }
  const values = { add, n: 41 }
  const entry = mock.module(new URL(source), { exports: values })
  try {
    assert.equal(Object.hasOwn(api, 'MockModuleContext'), false)
    assert.equal(entry.constructor.name, 'MockModuleContext')
    assert.equal(entry.restore, entry.constructor.prototype.restore)
    assert.equal(entry.restore.length, 0)
    assert.equal(Object.keys(entry).length, 0)
    assert.throws(entry.restore, TypeError)
    assert.throws(() => mock.module(source), { code: 'ERR_INVALID_STATE' })
    values.n = 1
    const a = await import(source)
    const b = await import(source)
    assert.notEqual(a, b)
    assert.equal(a.add, add)
    assert.equal(b.n, 41)
    assert.equal(prior.n, 10)
    assert.equal('default' in a, false)
    const consumer = 'import { add, n } from ' + JSON.stringify(source) + ';export default add(n)'
    assert.equal((await import('data:text/javascript,' + encodeURIComponent(consumer))).default, 42)
    assert.deepEqual(calls, [41])
  } finally {
    assert.equal(entry.restore(), undefined)
  }
  assert.equal(await import(source), prior)
  const next = mock.module(source, { cache: true, exports: { default: add } })
  entry.restore()
  const cached = await import(source)
  assert.equal(cached.default, add)
  assert.equal(await import(source), cached)
  mock.restoreAll()
  assert.equal(await import(source), prior)
  next.restore()
  return 'ok'
}

// 模拟只影响后续加载，不改项目源码。两种缓存策略均需在还原时恢复原先的 CommonJS 项。
async function common(require) {
  const assert = require('node:assert/strict')
  const { mock } = require('node:test')
  const { resolve } = require('node:path')
  const { pathToFileURL } = require('node:url')
  const path = resolve('subject.cjs')
  const url = pathToFileURL(path)
  const original = require(path)
  const prior = require.cache[path]
  assert.equal(original.n, 7)
  for (const cache of [false, true]) {
    const fn = x => x + 1
    const entry = mock.module(url, { cache, exports: { fn } })
    try {
      assert.equal(require.cache[path], undefined)
      const a = require(path)
      const b = require(path)
      assert.equal(a.fn(1), 2)
      assert.equal(b.fn, fn)
      assert.equal(a === b, cache)
      assert.equal(require.cache[path]?.exports, cache ? a : undefined)
      const namespace = await import(url)
      assert.equal(namespace.fn, fn)
      assert.equal(namespace.default.fn, fn)
      assert.equal(namespace['module.exports'], namespace.default)
      assert.equal(namespace.default === a, cache)
    } finally {
      entry.restore()
    }
    assert.equal(require.cache[path], prior)
    assert.equal(require(path), original)
  }
  const invalid = mock.module(url, { exports: { default: 12, n: 7 } })
  try {
    assert.throws(() => require(path), /named exports cannot be applied/)
  } finally {
    invalid.restore()
  }
  const missing = resolve('absent.cjs')
  assert.throws(() => mock.module(pathToFileURL(missing)), { code: 'ERR_MODULE_NOT_FOUND' })
  assert.throws(() => require(missing), { code: 'MODULE_NOT_FOUND' })
  assert.throws(() => mock.module(url, { cache: 1 }), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => mock.module(url, { exports: {}, namedExports: {} }), { code: 'ERR_INVALID_ARG_VALUE' })
  return 'ok'
}

// 嵌套目录的延迟回调按调用文件定位，加上根目录同名文件，排除错误地按 cwd 替换。
async function json(require) {
  const assert = require('node:assert/strict')
  const { mock } = require('node:test')
  const original = require('./subject.json')
  const load = () => import('./subject.json', { with: { type: 'json' } })
  const before = await load()
  assert.equal(original.n, 7)
  assert.equal(before.default, original)
  const create = require('./nested dir/create.cjs')
  await Promise.resolve()
  const context = create(mock)
  try {
    const nested = require('./nested dir/subject.json')
    assert.equal(nested.n, 11)
    assert.equal(original.n, 7)
    assert.equal(await load(), before)
    assert.equal((await import('./nested dir/subject.json', { with: { type: 'json' } })).default, nested)
  } finally {
    context.restore()
  }
  assert.equal(require('./nested dir/subject.json').n, 8)
  assert.equal(require('./subject.json'), original)
  const entry = mock.module('./subject.json', { cache: true, exports: { n: 13 } })
  try {
    await assert.rejects(import('./subject.json'), { code: 'ERR_IMPORT_ATTRIBUTE_MISSING' })
    const value = await load()
    assert.equal(value.n, 13)
    assert.equal('default' in value, false)
    assert.equal(await load(), value)
    assert.equal(require('./subject.json').n, 13)
  } finally {
    entry.restore()
  }
  assert.equal(require('./subject.json'), original)
  assert.equal(await load(), before)
  return 'ok'
}

// 带前缀和不带前缀的路径模块共用注册项，原始引用与内建模块直接查询保持不变。
async function paths(require) {
  const assert = require('node:assert/strict')
  const { mock } = require('node:test')
  for (const name of ['path', 'path/posix', 'path/win32']) {
    const id = 'node:' + name
    const original = require(id)
    const before = await import(id)
    const join = original.join
    const calls = []
    function reverse(a, b) {
      calls.push([a, b])
      return b + ':' + a
    }
    for (const cache of [false, true]) {
      const entry = mock.module(cache ? id : name, { cache, exports: { join: reverse } })
      try {
        assert.throws(() => mock.module(cache ? name : id), { code: 'ERR_INVALID_STATE' })
        const a = require(id)
        const b = require(name)
        assert.equal(a === b, cache)
        assert.equal(b.join, reverse)
        assert.equal(a.join('x', 'y'), 'y:x')
        const namespace = await import(id)
        assert.equal((await import(name)) === namespace, cache)
        assert.equal(namespace.default === a, cache)
        assert.equal(namespace['module.exports'], namespace.default)
        assert.equal(namespace.join('a', 'b'), 'b:a')
        const source = 'export { join } from ' + JSON.stringify(id) + '; // ' + cache
        const consumer = await import('data:text/javascript,' + encodeURIComponent(source))
        assert.equal(consumer.join, reverse)
        assert.equal(process.getBuiltinModule(name), original)
        assert.equal(process.getBuiltinModule(id), original)
        assert.equal(original.join, join)
        assert.equal(before.join, join)
      } finally {
        entry.restore()
      }
      assert.equal(require(id), original)
      assert.equal(await import(id), before)
    }
    assert.deepEqual(calls, [['x', 'y'], ['a', 'b'], ['x', 'y'], ['a', 'b']])
  }
  return 'ok'
}

// 函数和对象导出的内置模块均可注册。测试框架、全局 Buffer 和已持有的原件继续独立工作。
async function builtins(require) {
  const assert = require('node:assert/strict')
  const { mock } = require('node:test')
  const { EventEmitter } = require('node:events')
  const bus = new EventEmitter()
  const seen = []
  bus.on('call', name => seen.push(name))
  const names = ['events', 'assert', 'assert/strict', 'buffer', 'util', 'util/types']
  for (const name of names) {
    const id = 'node:' + name
    const before = require(id)
    const original = await import(id)
    const notify = () => bus.emit('call', name)
    const entry = mock.module(name, { cache: true, exports: { notify } })
    try {
      assert.throws(() => mock.module(id), { code: 'ERR_INVALID_STATE' })
      assert.equal(require(name), require(id))
      const imported = await import(id)
      assert.equal(imported.notify, notify)
      assert.equal(imported.default, require(name))
      assert.equal(imported.notify(), true)
      assert.equal(process.getBuiltinModule(id), before)
      assert.equal(original.default, before)
      assert.equal('notify' in before, false)
      assert.equal(Buffer.from(name).toString(), name)
    } finally {
      entry.restore()
    }
    assert.equal(require(name), before)
    assert.equal(await import(id), original)
  }
  assert.deepEqual(seen, names)
  assert.throws(() => mock.module('node:missing-in-this-session'), { code: 'ERR_MODULE_NOT_FOUND' })
  // 只推进模拟时钟。计时器追踪器应操作原始内置模块，不应改写脚本的模块替身。
  const timers = require('node:timers')
  const initial = timers.setTimeout
  const fake = () => 23
  const entry = mock.module('node:timers', { cache: true, exports: { setTimeout: fake } })
  try {
    const subject = require('timers')
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      assert.equal(subject.setTimeout, fake)
      assert.notEqual(timers.setTimeout, initial)
      let calls = 0
      timers.setTimeout(() => calls++, 5)
      mock.timers.tick(5)
      assert.equal(calls, 1)
    } finally {
      mock.timers.reset()
    }
    assert.equal(timers.setTimeout, initial)
    assert.equal(subject.setTimeout(), 23)
  } finally {
    entry.restore()
  }
  assert.equal(require('node:timers'), timers)
  return 'ok'
}

function registerTests() {
  const assert = require('node:assert/strict')
  const { test } = require('node:test')
  test('parent', async t => {
    const original = require('./subject.cjs')
    const parent = t.mock.module('./subject.cjs', { exports: { n: 11 } })
    assert.equal(parent.constructor.name, 'MockModuleContext')
    assert.equal(require('./subject.cjs').n, 11)
    await t.test('nested', async child => {
      const url = require('node:url').pathToFileURL(require.resolve('./source.mjs'))
      child.mock.module(url, { exports: { n: 12 } })
      assert.equal((await import(url)).n, 12)
      child.after(async () => assert.equal((await import(url)).n, 12))
    })
    assert.equal((await import('./source.mjs')).n, 8)
    assert.equal(require('./subject.cjs').n, 11)
    parent.restore()
    assert.equal(require('./subject.cjs'), original)
    t.mock.module('./subject.cjs', { exports: { n: 13 } })
    t.after(() => assert.equal(require('./subject.cjs').n, 13))
  })
  test('next', () => assert.equal(require('./subject.cjs').n, 7))
}

async function lifecycle(require) {
  const assert = require('node:assert/strict')
  const { run } = require('node:test')
  const passed = []
  for await (const { type, data } of run({ files: ['fixture/test.cjs'], isolation: 'none' })) {
    if (type === 'test:fail') throw data.details.error
    if (type === 'test:pass') passed.push(data.name)
  }
  assert.deepEqual(passed, ['nested', 'parent', 'next'])
  return 'ok'
}

export function mockModuleCases() {
  function sample(label, run, files = {}) {
    const id = 'behavior/mock-module-' + label
    const sourceVerificationTypes = { [tracker]: 'call', [restore]: 'call' }
    if (run === esm || run === lifecycle) sourceVerificationTypes[context] = 'factory'
    // 原生 mock.module 根据调用文件建立解析基准。脚本入口是匿名函数，实际注册必须由项目模块发起。
    const source = '(' + run.toString() + ')(require)'
    const useModule = run !== disabled && run !== lifecycle
    if (useModule) files['caller.cjs'] = 'module.exports = ' + source
    return {
      id, filename: id + '.cjs', category: 'behavior', modules: ['node:test'],
      ...(run === disabled ? { apis: [tracker] } : {
        flags: [flag], mode: 'memory', apis: Object.keys(sourceVerificationTypes), sourceVerificationTypes,
      }),
      fixtures: Object.entries(files).map(([path, source]) => ({ path, base64: Buffer.from(source).toString('base64') })),
      source: useModule ? "return await require(require('node:path').resolve('caller.cjs'))" : 'return await ' + source,
    }
  }
  return [
    sample('disabled', disabled),
    sample('esm', esm),
    sample('paths', paths),
    sample('builtins', builtins),
    sample('commonjs', common, { 'subject.cjs': 'module.exports = { n: 7 }' }),
    sample('json', json, {
      'subject.json': '{"n":7}',
      'nested dir/subject.json': '{"n":8}',
      'nested dir/create.cjs': "module.exports = mock => mock.module('./subject.json', { exports: { default: { n: 11 } } })",
    }),
    sample('lifecycle', lifecycle, {
      'fixture/test.cjs': '(' + registerTests.toString() + ')()',
      'fixture/subject.cjs': 'module.exports = { n: 7 }',
      'fixture/source.mjs': 'export const n = 8',
    }),
  ]
}
