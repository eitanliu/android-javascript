const assert = require('node:assert/strict')
const { register, registerHooks } = require('node:module')
assert.equal(register.length, 1)
assert.throws(() => register('./missing.mjs'), { code: 'ERR_UNSUPPORTED_RESOLVE_REQUEST' })
assert.throws(() => register('./absent.mjs', 'file:///loader/entry.mjs'), { code: 'ERR_MODULE_NOT_FOUND' })
const hook = registerHooks({
  resolve(name, context, next) {
    if (name === 'after-error') return { url: 'node:path', shortCircuit: true }
    return next(name, context)
  },
})
try {
  assert.equal(require('after-error'), require('node:path'))
} finally {
  hook.deregister()
}
'ok'
