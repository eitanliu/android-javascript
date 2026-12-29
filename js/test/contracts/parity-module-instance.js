const assert = require('node:assert/strict')
const Module = require('node:module')
assert.equal(Module, require('module'))
assert.equal(Module.Module, Module)
assert.equal(Module.name, 'Module')
const named = new Module.Module('object-entry.js')
assert.equal(named.constructor, Module)
assert.equal(named.id, 'object-entry.js')
assert.equal(named.path, '.')
assert.equal(named.paths, undefined)
assert.equal(named.filename, null)
assert.equal(named.loaded, false)
assert.deepEqual(named.exports, {})
assert.deepEqual(named.children, [])
const first = new Module()
assert.deepEqual(Object.keys(first), ['id', 'path', 'exports', 'filename', 'loaded', 'children'])
assert.equal(first.filename, null)
assert.equal(first.parent, undefined)
assert.equal(first.path, '.')
assert.equal(first.isPreloading, false)
assert.equal(first.require, Module.prototype.require)
assert.equal(first.require('node:path'), require('node:path'))
assert.throws(() => first.require(''), { code: 'ERR_INVALID_ARG_VALUE' })
assert.throws(() => first.require(null), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => new Module(1), { code: 'ERR_INVALID_ARG_TYPE' })
const parent = new Module('/fixture/parent.cjs', null)
parent.filename = parent.id
const child = new Module('independent', parent)
assert.equal(child.parent, parent)
assert.equal(parent.parent, null)
assert.equal(parent.children[0], child)
child.parent = first
assert.equal(child.parent, first)
assert.equal(parent.children[0], child)
assert.equal(first.children.length, 0)

// 手动加载不自动加入 require.cache，按文件名选择最长的已注册扩展。
const manual = '/fixture/nested/manual.fixture.js'
Module._extensions['.fixture.js'] = (instance, filename) => {
  assert.equal(instance, child)
  assert.equal(instance.filename, manual)
  assert.equal(instance.loaded, false)
  instance._compile('module.exports = [__filename, __dirname, require === module.require, module.loaded]', filename)
}
try {
  assert.equal(child.load(manual), undefined)
  assert.equal(child.loaded, true)
  assert.equal(child.id, 'independent')
  assert.equal(child.path, '.')
  assert.deepEqual(child.paths, ['/fixture/nested/node_modules', '/fixture/node_modules', '/node_modules'])
  assert.deepEqual(child.exports, [manual, '/fixture/nested', false, false])
  assert.equal(require.cache[manual], undefined)
  assert.throws(() => child.load(manual), { code: 'ERR_INTERNAL_ASSERTION' })
} finally {
  delete Module._extensions['.fixture.js']
}
const missing = new Module()
assert.throws(() => missing.load('/fixture/not-present.cjs'), { code: 'ENOENT' })
assert.equal(missing.loaded, false)
assert.equal(missing.filename, '/fixture/not-present.cjs')

// 加载期间先登记模块，失败时原地移除，后续通过不同父模块加载仍保留第一个父模块。
const hooks = Module.registerHooks({
  resolve(name, context, next) {
    if (!name.startsWith('instance:')) return next(name, context)
    return { url: 'file:///fixture/' + name.slice(9) + '.cjs', format: 'commonjs', shortCircuit: true }
  },
  load(url, context, next) {
    if (!url.startsWith('file:///fixture/')) return next(url, context)
    const source = url.endsWith('/failure.cjs') ? 'throw Error("module failure")'
      : 'module.exports = { module, during: module.loaded, pre: module.isPreloading, cached: require.cache[__filename] === module }'
    return { source, format: 'commonjs', shortCircuit: true }
  },
})
try {
  const independent = new Module('direct')
  independent.load('/fixture/direct.cjs')
  assert.equal(independent.exports.module, independent)
  assert.equal(independent.exports.cached, false)
  assert.equal(independent.loaded, true)
  assert.equal(require.cache['/fixture/direct.cjs'], undefined)
  const children = parent.children
  assert.throws(() => parent.require('instance:failure'), /module failure/)
  assert.equal(parent.children, children)
  assert.equal(children.length, 1)
  assert.equal(require.cache['/fixture/failure.cjs'], undefined)
  const result = parent.require('instance:regular')
  assert.equal(result.cached, true)
  assert.equal(result.during, false)
  assert.equal(result.module.loaded, true)
  assert.equal(result.pre, false)
  assert.equal(parent.require('instance:regular'), result)
  assert.equal(children.length, 2)
  assert.equal(first.require('instance:regular'), result)
  assert.equal(first.children[0], result.module)
  assert.equal(result.module.parent, parent)
  assert.equal(require.cache['/fixture/regular.cjs'], result.module)
  Module._preloadModules(['instance:preload'])
  const preloaded = parent.require('instance:preload')
  assert.equal(preloaded.pre, true)
  assert.equal(preloaded.module.isPreloading, false)
  assert.equal(preloaded.module.parent.id, 'internal/preload')
} finally {
  hooks.deregister()
}

// 共享依赖与回边都只加载一次。同步依赖图检查不能额外调用用户钩子。
const modules = {
  root: "export { left } from 'graph:left'; export { right } from 'graph:right'",
  left: "export { answer as left } from 'graph:shared'",
  right: "import { answer } from 'graph:shared'; export const right = answer + 1",
  shared: "import 'graph:left'; export const answer = 42",
}
const loads = []
const graph = Module.registerHooks({
  resolve(name, context, next) {
    if (!name.startsWith('graph:')) return next(name, context)
    if (name === 'graph:shared') assert.match(context.parentURL, /^file:\/\/\/fixture\/(left|right)\.mjs$/)
    return { shortCircuit: true, url: 'file:///fixture/' + name.slice(6) + '.mjs', format: 'module' }
  },
  load(url, context, next) {
    if (!url.startsWith('file:///fixture/')) return next(url, context)
    const name = url.split('/').pop().slice(0, -4)
    loads.push(name)
    return { source: modules[name], shortCircuit: true, format: 'module' }
  },
})
try {
  const ns = require('graph:root')
  assert.equal(ns.left, 42)
  assert.equal(ns.right, 43)
  assert.equal(require('graph:root'), ns)
  assert.deepEqual(loads, ['root', 'left', 'shared', 'right'])
} finally {
  graph.deregister()
}
'ok'
