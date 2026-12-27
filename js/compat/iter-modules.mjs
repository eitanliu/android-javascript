import { streamIteratorFlag } from './protocol.mjs'

// 启动时未启用的内置模块，即使随后修改公开参数数组，也不能获得加载权限。
async function disabled(require, flag) {
  const assert = require('node:assert/strict')
  const { builtinModules, isBuiltin } = require('node:module')
  const warnings = []
  const observe = warning => warnings.push(warning.name)
  process.on('warning', observe)
  assert.equal(process.execArgv.includes(flag), false)
  process.execArgv.push(flag)
  try {
    for (const bare of ['stream/iter', 'zlib/iter']) {
      for (const id of [bare, 'node:' + bare]) {
        assert.equal(builtinModules.includes(id), false)
        assert.equal(isBuiltin(id), false)
        assert.equal(process.getBuiltinModule(id), undefined)
        assert.notEqual(require.resolve.paths(id), null)
        assert.throws(() => require.resolve(id), { code: 'MODULE_NOT_FOUND' })
        const unknown = 'ERR_UNKNOWN_BUILTIN_MODULE'
        assert.throws(() => require(id), { code: id === bare ? 'MODULE_NOT_FOUND' : unknown })
        await assert.rejects(import(id), { code: id === bare ? 'ERR_MODULE_NOT_FOUND' : unknown })
      }
    }
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(warnings, [])
    return 'ok'
  } finally {
    process.execArgv.pop()
    process.off('warning', observe)
  }
}

// 两端断言与独立报告共用同一份逐项清单。未启用实验选项时不导入实验模块。
export function iterExports(bare) {
  const protocols = ['toStreamable', 'toAsyncStreamable', 'broadcastProtocol', 'shareProtocol', 'shareSyncProtocol', 'drainableProtocol']
  const factories = ['push', 'duplex', 'from', 'fromSync', 'pull', 'pullSync', 'pipeTo', 'pipeToSync',
    'bytes', 'text', 'arrayBuffer', 'array', 'bytesSync', 'textSync', 'arrayBufferSync', 'arraySync', 'merge', 'broadcast']
  const share = ['share', 'shareSync']
  const tools = ['tap', 'tapSync', 'ondrain']
  const bridges = ['fromReadable', 'fromWritable', 'toReadable', 'toReadableSync', 'toWritable']
  const names = bare === 'stream/iter'
    ? ['Stream', ...protocols, ...factories, 'Broadcast', ...share, 'Share', 'SyncShare', ...tools, ...bridges]
    : ['compress', 'decompress'].flatMap(action => ['', 'Sync'].flatMap(suffix =>
      ['Gzip', 'Deflate', 'Brotli', 'Zstd'].map(codec => action + codec + suffix)))
  const entries = bare === 'stream/iter' ? [...factories, ...share, ...tools, ...protocols] : []
  const namespaces = bare === 'stream/iter' ? { Broadcast: 'from', Share: 'from', SyncShare: 'fromSync' } : {}
  return { names, protocols, entries, namespaces }
}

// 验证公开导出和别名，不把单纯获得函数引用计入调用覆盖。
function exportsOf(assert, bare, api, schema) {
  const { names, protocols, entries, namespaces } = schema
  assert.equal(Object.getPrototypeOf(api), Object.prototype)
  assert.deepEqual(Reflect.ownKeys(api), names)
  for (const name of names) {
    const field = Object.getOwnPropertyDescriptor(api, name)
    assert.ok(field.enumerable && field.writable && field.configurable)
    if (protocols.includes(name)) {
      assert.equal(api[name], Symbol.for('Stream.' + name))
    } else if (name === 'Stream') {
      assert.equal(Object.isFrozen(api.Stream), true)
      assert.equal(Object.getPrototypeOf(api.Stream), Object.prototype)
      assert.deepEqual(Reflect.ownKeys(api.Stream), entries)
      for (const key of entries) assert.equal(api.Stream[key], api[key])
    } else if (Object.hasOwn(namespaces, name)) {
      const fieldName = namespaces[name]
      const namespace = api[name]
      assert.equal(Object.getPrototypeOf(namespace), null)
      assert.equal(Object.isExtensible(namespace), true)
      assert.deepEqual(Reflect.ownKeys(namespace), [fieldName])
      assert.equal(typeof namespace[fieldName], 'function')
      assert.equal(namespace[fieldName].name, fieldName)
      assert.equal(namespace[fieldName].length, 2)
      assert.notEqual(namespace[fieldName], api[fieldName])
    } else {
      const zero = bare === 'zlib/iter' || ['push', 'duplex', 'merge', 'broadcast'].includes(name)
      assert.equal(typeof api[name], 'function', name)
      assert.equal(api[name].name, name)
      assert.equal(api[name].length, zero ? 0 : 1, name)
    }
  }
  return names
}

// 两种加载顺序都要验证。只解析名称不应触发警告，每个模块实际加载时仅发出一次。
async function enabled(require, flag, order, check, schemas) {
  const assert = require('node:assert/strict')
  const module = require('node:module')
  const original = [...process.execArgv]
  assert.equal(original.filter(value => value === flag).length, 1)
  process.execArgv.splice(process.execArgv.indexOf(flag), 1)
  const warnings = []
  const collect = warning => warnings.push([warning.name, warning.code, warning.message])
  const next = () => new Promise(resolve => setImmediate(resolve))
  process.on('warning', collect)
  try {
    const expected = []
    const loaded = []
    for (const [bare, first] of order) {
      const id = 'node:' + bare
      assert.equal(module.builtinModules.includes(bare), true)
      assert.equal(module.builtinModules.includes(id), false)
      for (const name of [bare, id]) {
        assert.equal(module.isBuiltin(name), true)
        assert.equal(require.resolve(name), name)
        assert.equal(require.resolve.paths(name), null)
      }
      await next()
      assert.deepEqual(warnings, expected)
      const api = first === 'esm' ? (await import(id)).default :
        first === 'process' ? process.getBuiltinModule(bare) : require(bare)
      await next()
      expected.push(['ExperimentalWarning', undefined, bare + ' is an experimental feature and might change at any time'])
      assert.deepEqual(warnings, expected)
      const names = check(assert, bare, api, schemas[bare])
      const namespace = await import(bare)
      assert.equal(await import(id), namespace)
      assert.equal(Object.getPrototypeOf(namespace), null)
      assert.equal(Object.isExtensible(namespace), false)
      assert.equal(namespace[Symbol.toStringTag], 'Module')
      assert.deepEqual(Object.keys(namespace), [...names, 'default'].sort())
      assert.equal(namespace.default, api)
      for (const name of names) assert.equal(namespace[name], api[name])
      for (const name of [bare, id]) {
        assert.equal(require(name), api)
        assert.equal(process.getBuiltinModule(name), api)
      }
      const key = bare === 'stream/iter' ? 'from' : 'compressGzip'
      const saved = api[key]
      try {
        api[key] = () => 'replaced'
        assert.equal(namespace[key], saved)
        module.syncBuiltinESMExports()
        assert.equal(namespace[key], api[key])
      } finally {
        api[key] = saved
        module.syncBuiltinESMExports()
      }
      assert.equal(namespace[key], saved)
      await next()
      assert.deepEqual(warnings, expected)
      loaded.push([bare, names.length])
    }
    return loaded
  } finally {
    process.execArgv.splice(0, process.execArgv.length, ...original)
    process.off('warning', collect)
  }
}

// 实验模块不写入默认公开路径清单。这里只登记标准模块识别和显式同步操作。
export function iterModuleCases() {
  const orders = [
    ['disabled'],
    ['stream-first', [['stream/iter', 'cjs'], ['zlib/iter', 'esm']]],
    ['zlib-first', [['zlib/iter', 'process'], ['stream/iter', 'esm']]],
  ]
  const modules = ['stream/iter', 'zlib/iter']
  const schemas = Object.fromEntries(modules.map(module => [module, iterExports(module)]))
  const iterVerificationTypes = {}
  for (const [module, { names, entries, namespaces }] of Object.entries(schemas)) {
    for (const key of names) iterVerificationTypes['node:' + module + '.' + key] = 'structure'
    for (const key of entries) iterVerificationTypes['node:' + module + '.Stream.' + key] = 'structure'
    for (const [name, key] of Object.entries(namespaces)) iterVerificationTypes['node:' + module + '.' + name + '.' + key] = 'structure'
  }
  return orders.map(([name, order]) => {
    const id = 'behavior/iter-modules-' + name
    const verificationTypes = {
      'node:module.builtinModules': 'value',
      'node:module.isBuiltin': 'call',
      'node:process.getBuiltinModule': 'call',
      ...(order ? { 'node:module.syncBuiltinESMExports': 'call' } : {}),
    }
    const apis = Object.keys(verificationTypes)
    const flag = JSON.stringify(streamIteratorFlag)
    return {
      id, filename: id + '.cjs', category: 'behavior',
      modules: ['node:module', 'node:process', 'node:stream/iter', 'node:zlib/iter'], apis, verifiedApis: apis, verificationTypes,
      ...(order ? { flags: [streamIteratorFlag], iterVerificationTypes: { ...iterVerificationTypes } } : {}),
      source: order
        ? 'return await (' + enabled + ')(require, ' + flag + ', ' + JSON.stringify(order) + ', ' + exportsOf + ', ' + JSON.stringify(schemas) + ')'
        : 'return await (' + disabled + ')(require, ' + flag + ')',
    }
  })
}
