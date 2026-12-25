const assert = require('node:assert/strict')
const mod = require('node:module')
assert.equal(mod.wrap('code'), '(function (exports, require, module, __filename, __dirname) { code\n});')
assert.ok(Array.isArray(mod.globalPaths))
assert.ok(Object.isFrozen(mod.constants.compileCacheStatus))
assert.equal(mod.constants.compileCacheStatus.DISABLED, 3)
assert.throws(() => mod.findPackageJSON(), { code: 'ERR_MISSING_ARGS' })
assert.throws(() => mod.findPackageJSON('node:fs'), { code: 'ERR_INVALID_URL_SCHEME' })
assert.throws(() => mod.findPackageJSON('./missing-entry.cjs', 'file:///entry.cjs'), { code: 'ERR_MODULE_NOT_FOUND' })
assert.throws(() => mod.registerHooks({ resolve: 42 }), { code: 'ERR_INVALID_ARG_TYPE' })
const calls = []
let attempts = 0
const lower = mod.registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'physical-alias') {
      return { shortCircuit: true, format: 'commonjs', url: 'file:///@hooks/custom%253Aanswer.js' }
    }
    if (specifier === 'custom:retry') return { shortCircuit: true, format: 'commonjs', url: specifier }
    if (specifier === 'custom:esm') {
      assert.ok(context.conditions.includes('import'))
      return { shortCircuit: true, format: 'module', url: specifier }
    }
    if (specifier === 'custom:answer') {
      calls.push('resolve')
      assert.ok(context.conditions.includes('require'))
      return { shortCircuit: true, format: 'commonjs', url: specifier }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url === 'file:///@hooks/custom%253Aanswer.js') {
      return { shortCircuit: true, format: 'commonjs', source: 'module.exports = 7' }
    }
    if (url === 'custom:retry') {
      const source = ++attempts === 1 ? 'throw Error("first attempt")' : 'module.exports = 2'
      return { shortCircuit: true, format: 'commonjs', source }
    }
    if (url === 'custom:esm') {
      return { shortCircuit: true, format: 'module', source: 'export default import.meta.url' }
    }
    if (url === 'custom:answer') {
      calls.push('load')
      return { shortCircuit: true, format: 'commonjs', source: 'module.exports = 6 * 7' }
    }
    return next(url, context)
  },
})
const upper = mod.registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'redirect-answer') {
      calls.push('redirect')
      return next('custom:answer', context)
    }
    if (specifier === 'redirect-builtin') return { shortCircuit: true, url: 'node:path' }
    return next(specifier, context)
  },
})
try {
  assert.equal(require('redirect-answer'), 42)
  assert.deepEqual(calls, ['redirect', 'resolve', 'load'])
  assert.equal(require('physical-alias'), 7)
  assert.throws(() => require('custom:retry'), /first attempt/)
  assert.equal(require('custom:retry'), 2)
  assert.equal((await import('custom:esm')).default, 'custom:esm')
  assert.equal(require('node:path').basename('/a/b'), 'b')
  assert.equal(require('redirect-builtin'), require('node:path'))
} finally {
  upper.deregister()
  lower.deregister()
}
assert.throws(() => require('absent-after-hooks'), { code: 'MODULE_NOT_FOUND' })
'ok'
