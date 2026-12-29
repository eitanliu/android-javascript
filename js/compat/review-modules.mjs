// 以两个公开入口分别建立模块对象，加载当前用例的项目和 npm 依赖。
async function moduleProject(require) {
  const assert = require('node:assert/strict')
  const mod = require('node:module')
  const path = require('node:path')
  const { pathToFileURL } = require('node:url')
  const root = path.resolve('project')
  const entry = path.join(root, 'entry.cjs')
  const parentURL = pathToFileURL(entry)
  const pkg = path.join(root, 'node_modules', 'sample')
  assert.equal(mod.Module, mod)
  for (const Type of [mod, mod.Module]) {
    const owner = new Type(entry)
    owner.filename = owner.id
    const module = new Type.Module('manual', owner)
    assert.equal(module.parent, owner)
    assert.equal(module.isPreloading, false)
    assert.equal(owner.children[0], module)
    module.parent = null
    assert.equal(module.parent, null)
    module.parent = owner
    assert.equal(module.load(entry), undefined)
    assert.equal(module.loaded, true)
    assert.equal(module.exports.kind, 'cjs')
    assert.equal(require.cache[entry], undefined)
    assert.equal(module.require('sample'), module.exports)
    assert.throws(() => module.require(''), { code: 'ERR_INVALID_ARG_VALUE' })
    assert.throws(() => module.load(entry), { code: 'ERR_INTERNAL_ASSERTION' })
    const local = Type.createRequire(parentURL)
    assert.equal(local.resolve('sample'), path.join(pkg, 'library.cjs'))
    assert.equal(local('sample'), module.exports)
    assert.equal(Type.createRequire(root + '/')('sample'), module.exports)
    assert.equal(Type.createRequire(parentURL.href.replace(/^file:/, 'FILE:'))('sample'), module.exports)
    assert.equal(Type.findPackageJSON('sample/private', parentURL), path.join(pkg, 'package.json'))
    assert.equal(Type.findPackageJSON('./entry.cjs', entry), path.join(root, 'package.json'))
    assert.throws(() => local('sample/private'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' })
    assert.throws(() => Type.findPackageJSON(), { code: 'ERR_MISSING_ARGS' })
    for (const base of ['relative', new URL('data:text/plain,item'), 'file:///x%2Fy']) {
      assert.throws(() => Type.createRequire(base), { code: 'ERR_INVALID_ARG_VALUE' })
    }
  }
  assert.equal((await import(pathToFileURL(path.join(root, 'entry.mjs')).href)).default, 'esm')
  return 'ok'
}

// 只检查普通 Node 禁用编译缓存的相同启动条件。项目未取得 V8 的磁盘缓存能力。
async function moduleSettings(require) {
  const assert = require('node:assert/strict')
  const mod = require('node:module')
  const path = require('node:path')
  const namespace = await import('node:path')
  const original = path.basename
  for (const Type of [mod, mod.Module]) {
    assert.ok(Array.isArray(Type.globalPaths))
    assert.equal(Type.wrap('body'), Type.wrapper[0] + 'body' + Type.wrapper[1])
    assert.equal(Type.wrapper.length, 2)
    assert.ok(Object.isFrozen(Type.builtinModules))
    for (const name of ['module', 'path', 'fs/promises', 'node:sea', 'node:test', 'node:test/reporters']) {
      assert.equal(Type.builtinModules.includes(name), true)
      assert.equal(Type.isBuiltin(name), true)
    }
    for (const name of ['test', 'test/reporters', 'sea', 'node:node:path', false, null]) {
      assert.equal(Type.isBuiltin(name), false)
    }
    try {
      path.basename = () => 'review'
      Type.syncBuiltinESMExports()
      assert.equal(namespace.basename('/dir/item'), 'review')
    } finally {
      path.basename = original
      Type.syncBuiltinESMExports()
    }
    assert.equal(namespace.basename('/dir/item'), 'item')
    assert.equal(Type.getCompileCacheDir(), undefined)
    assert.equal(Type.constants.compileCacheStatus.DISABLED, 3)
    assert.deepEqual(Type.enableCompileCache({ portable: true }), {
      status: 3, message: 'Disabled by NODE_DISABLE_COMPILE_CACHE',
    })
    assert.throws(() => Type.enableCompileCache({ directory: 1 }), { code: 'ERR_INVALID_ARG_TYPE' })
    assert.equal(Type.flushCompileCache(), undefined)
    assert.equal(Type.stripTypeScriptTypes('let n: number = 2;'), 'let n         = 2;')
    assert.throws(() => Type.stripTypeScriptTypes('', { mode: 'invalid' }), { code: 'ERR_INVALID_ARG_VALUE' })
  }
  return 'ok'
}

// 只在回调选择的模块中替换数据，退订后新的导入不再经过这组钩子。
async function moduleHooks(require) {
  const assert = require('node:assert/strict')
  const mod = require('node:module')
  for (const Type of [mod, mod.Module]) {
    assert.throws(() => Type.registerHooks({ resolve: 1 }), { code: 'ERR_INVALID_ARG_TYPE' })
    assert.throws(() => Type.registerHooks({ load: true }), { code: 'ERR_INVALID_ARG_TYPE' })
    const empty = Type.registerHooks({ resolve: null, load: false })
    try {
      assert.equal(empty.resolve, null)
      assert.equal(empty.load, false)
      assert.equal(require('node:path').sep, '/')
    } finally {
      empty.deregister()
    }
  }
  const log = []
  const base = mod.registerHooks({
    resolve(name, context, next) {
      if (name !== 'review:target') return next(name, context)
      log.push('resolve')
      return { shortCircuit: true, url: 'data:text/javascript,export default 21', format: 'module' }
    },
    load(url, context, next) {
      const result = next(url, context)
      if (!url.startsWith('data:text/javascript,export default 21')) return result
      log.push('load')
      return { ...result, source: 'export default 42' }
    },
  })
  const outer = mod.Module.registerHooks({
    resolve(name, context, next) {
      if (name === 'review:target') log.push('outer')
      return next(name, context)
    },
  })
  try {
    const value = await import('review:target')
    assert.equal(value.default, 42)
    assert.equal((await import('data:text/javascript,export default 7')).default, 7)
    outer.deregister()
    assert.equal(await import('review:target'), value)
    assert.deepEqual(log, ['outer', 'resolve', 'load', 'resolve'])
  } finally {
    outer.deregister()
    base.deregister()
  }
  return 'ok'
}

function dual(type, names) {
  return Object.fromEntries(['node:module.', 'node:module.Module.'].flatMap(prefix =>
    names.trim().split(/\s+/).map(key => [prefix + key, type])))
}

function review(label, run, verificationTypes, options = {}) {
  const id = 'behavior/review-module-' + label
  const apis = Object.keys(verificationTypes)
  return {
    id, filename: id + '.cjs', category: 'behavior', mode: 'default', modules: ['node:module'], apis,
    verifiedApis: apis, verificationTypes, source: 'return await (' + run.toString() + ')(require)', ...options,
  }
}

function fixtures(files) {
  return Object.entries(files).map(([path, source]) => ({ path, base64: Buffer.from(source).toString('base64') }))
}

export function moduleReviewCases() {
  const payload = { version: 3, sources: ['local.ts'], names: [], mappings: 'AAAA' }
  const mapped = 'module.exports = 42\n//# sourceMappingURL=data:application/json;base64,' +
    Buffer.from(JSON.stringify(payload)).toString('base64')
  const main = 'module.exports = [module.id, require.main === module, module.loaded]'
  return [
    review('project', moduleProject, {
      ...dual('constructor', 'Module'),
      ...dual('call', 'createRequire findPackageJSON prototype.load prototype.require'),
      ...dual('getter', 'prototype.isPreloading prototype.parent'),
    }, {
      mode: 'memory',
      fixtures: fixtures({
        'project/package.json': JSON.stringify({ name: 'review' }),
        'project/entry.cjs': 'module.exports = require("sample")',
        'project/entry.mjs': 'export { default } from "sample"',
        'project/node_modules/sample/package.json': JSON.stringify({
          name: 'sample', exports: { '.': { require: './library.cjs', import: './library.mjs' } },
        }),
        'project/node_modules/sample/library.cjs': 'module.exports = { kind: "cjs" }',
        'project/node_modules/sample/library.mjs': 'export default "esm"',
      }),
    }),
    review('settings', moduleSettings, {
      ...dual('value', 'globalPaths wrapper builtinModules constants'),
      ...dual('call', 'isBuiltin wrap syncBuiltinESMExports enableCompileCache getCompileCacheDir flushCompileCache stripTypeScriptTypes'),
    }, { env: { NODE_DISABLE_COMPILE_CACHE: '1' } }),
    review('hooks', moduleHooks, dual('call', 'registerHooks')),
    review('map-filter', sourceMapFilter, {
      ...dual('constructor', 'SourceMap'),
      ...dual('call', 'getSourceMapsSupport setSourceMapsSupport findSourceMap'),
      'node:module.SourceMap.prototype.payload': 'getter',
      'node:module.SourceMap.prototype.lineLengths': 'getter',
      'node:module.SourceMap.prototype.findEntry': 'call',
      'node:module.SourceMap.prototype.findOrigin': 'call',
    }, {
      mode: 'memory',
      fixtures: fixtures({
        'app-0.cjs': mapped, 'app-1.cjs': mapped,
        'node_modules/shared/lib-0.cjs': mapped, 'node_modules/shared/lib-1.cjs': mapped,
      }),
    }),
    review('entries', moduleEntries, {
      ...dual('call', 'runMain'),
      ...dual('error', 'register'),
    }, {
      mode: 'memory',
      fixtures: fixtures({ 'main-0.cjs': main, 'main-1.cjs': main }),
    }),
  ]
}

// 按节点依赖目录过滤映射，关闭时外部包不应挤占应用自己的内联映射。
async function sourceMapFilter(require) {
  const assert = require('node:assert/strict')
  const mod = require('node:module')
  const { resolve } = require('node:path')
  const { pathToFileURL } = require('node:url')
  const payload = { version: 3, sources: ['local.ts'], names: ['start'], mappings: 'AAAAA' }
  const prior = mod.getSourceMapsSupport()
  try {
    for (const [index, Type] of [mod, mod.Module].entries()) {
      const map = new Type.SourceMap(payload, { lineLengths: [12] })
      assert.deepEqual(map.lineLengths, [12])
      assert.equal(map.payload.sources[0], 'local.ts')
      assert.equal(map.findEntry(0, 0).name, 'start')
      assert.deepEqual(map.findOrigin(1, 2), { name: 'start', fileName: 'local.ts', lineNumber: 1, columnNumber: 2 })
      assert.throws(() => new Type.SourceMap(null), { code: 'ERR_INVALID_ARG_TYPE' })
      assert.throws(() => Type.setSourceMapsSupport(true, { nodeModules: 1 }), { code: 'ERR_INVALID_ARG_TYPE' })
      const nodeModules = index === 1
      Type.setSourceMapsSupport(true, { nodeModules })
      assert.equal(Type.getSourceMapsSupport().nodeModules, nodeModules)
      const entry = resolve('app-' + index + '.cjs')
      const dependency = resolve('node_modules/shared/lib-' + index + '.cjs')
      assert.equal(require(entry), 42)
      assert.equal(require(dependency), 42)
      const local = Type.findSourceMap(entry)
      assert.ok(local instanceof Type.SourceMap)
      assert.equal(local.findEntry(0, 0).originalSource, pathToFileURL(resolve('local.ts')).href)
      assert.equal(Type.findSourceMap(pathToFileURL(entry).href), local)
      assert.equal(!!Type.findSourceMap(dependency), nodeModules)
      assert.equal(Type.findSourceMap('node:path'), undefined)
    }
  } finally {
    mod.setSourceMapsSupport(prior.enabled, prior)
  }
  return 'ok'
}

// 主模块必须在业务代码执行前已登记。无效加载器在查找当前项目文件时失败。
async function moduleEntries(require) {
  const assert = require('node:assert/strict')
  const mod = require('node:module')
  const { resolve } = require('node:path')
  const { pathToFileURL } = require('node:url')
  for (const [index, Type] of [mod, mod.Module].entries()) {
    const file = resolve('main-' + index + '.cjs')
    Type.runMain(file)
    const main = require.cache[file]
    assert.equal(main, process.mainModule)
    assert.equal(main.parent, null)
    assert.equal(main.loaded, true)
    assert.deepEqual(main.exports, ['.', true, false])
    assert.throws(() => Type.register('./missing-loader.mjs', pathToFileURL(file)), { code: 'ERR_MODULE_NOT_FOUND' })
  }
  return 'ok'
}
